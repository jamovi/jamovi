
import platform

import tempfile
from uuid import uuid4

from asyncio import wait
from asyncio import ensure_future as create_task
from asyncio import Queue
from asyncio import QueueFull
from asyncio import CancelledError
from asyncio import FIRST_EXCEPTION


from .utils import req_str
from .engine import Engine

import logging

log = logging.getLogger(__name__)


class EngineManager:

    def __init__(self, data_path, queue, config, monitor=None):

        self._data_path = data_path
        self._queue = queue
        self._config = config
        self._monitor = monitor

        self._requests = [ None ] * queue.qsize
        self._engines = [ None ] * queue.qsize
        self._latest = [ None ] * queue.qsize  # the analysis each was last sent
        self._next_conn_index = 0

        self._message_id = 1
        self._listeners = [ ]
        self._notifications = Queue(maxsize=0)

        if platform.uname().system == 'Windows':
            self._conn_root = "ipc://{}".format(str(uuid4()))
        else:
            self._dir = tempfile.TemporaryDirectory()  # assigned to self so it doesn't get cleaned up
            self._conn_root = "ipc://{}/conn".format(self._dir.name)

        for index in range(queue.qsize):
            engine = Engine(
                parent=self,
                data_path=data_path,
                conn_root=self._conn_root,
                config=self._config,
                monitor=self._monitor)
            self._engines[index] = engine

        self._run_loop_task = create_task(self._run_loop())

        mem_limit = self._config.get('memory_limit_engine', None)
        if mem_limit and platform.uname().system == 'Linux':
            log.info('Applying engine memory limit %s Mb', mem_limit)

    def notifications(self):
        return self._notifications

    async def _run_loop(self):
        tasks = set()
        try:
            async for analysis in self._queue.stream():
                task = create_task(self._run_analysis(analysis))
                for t in tasks:
                    try:
                        if t.done():
                            # if the task threw an exception, then let's deal
                            # with that here
                            t.result()
                    except CancelledError:
                        pass
                    except Exception as e:
                        log.exception(e)
                tasks = set(filter(lambda t: not t.done(), tasks))
                tasks.add(task)
        except CancelledError:
            raise
        except Exception as e:
            log.exception(e)
        finally:
            for task in tasks:
                task.cancel()

    async def _run_analysis(self, analysis):
        request, stream = analysis

        index = self._choose_engine(request)
        self._latest[index] = (request.instanceId, request.analysisId)

        try:
            log.debug('%s %s on %s', 'running', req_str(request), index)
            self._requests[index] = (request, stream)
            await self._engines[index].run(request, stream)
            log.debug('%s %s', 'completed', req_str(request))
        except CancelledError:
            log.debug('%s %s', 'cancelled', req_str(request))
            raise
        except Exception as e:
            log.exception(e)
        finally:
            if self._requests[index] == (request, stream):
                self._requests[index] = None

    def _choose_engine(self, request):
        """the index of the engine to send the request to"""

        key = (request.instanceId, request.analysisId)
        indices = range(len(self._engines))

        # when an analysis changes, the engine that was running it can be free
        # by now, but still be working on it. only another request interrupts
        # it, so that's where this one goes
        for index in indices:
            if self._latest[index] == key and (
                    self._requests[index] is not None or self._engines[index].is_busy):
                return index

        free = [ index for index in indices if self._requests[index] is None ]
        if not free:
            raise QueueFull

        # and others are kept away from it, if there's a choice
        return min(free, key=lambda index: self._engines[index].is_busy)

    async def start(self):
        await wait(map(lambda e: create_task(e.start()), self._engines), return_when=FIRST_EXCEPTION)

    async def stop(self):
        await wait(map(lambda e: create_task(e.stop()), self._engines), return_when=FIRST_EXCEPTION)

    async def restart_engines(self):
        await wait(map(lambda e: create_task(e.restart()), self._engines), return_when=FIRST_EXCEPTION)

    def add_engine_listener(self, listener):
        self._listeners.append(('engine-event', listener))

    def _notify_engine_event(self, *args):
        for listener in self._listeners:
            if listener[0] == 'engine-event':
                listener[1](*args)
