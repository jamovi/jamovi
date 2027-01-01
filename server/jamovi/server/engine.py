

import os
import os.path as path
import platform

import threading
import subprocess
from enum import Enum

import nanomsg

from .jamovi_pb2 import ComsMessage
from .jamovi_pb2 import AnalysisStatus
from .jamovi_pb2 import AnalysisRequest
from .jamovi_pb2 import AnalysisResponse
from .jamovi_pb2 import Status as MessageStatus

import logging
from asyncio import get_event_loop
from asyncio import Queue
from asyncio import ensure_future as create_task
from asyncio import CancelledError
from asyncio import wait
from asyncio import wait_for
from asyncio import TimeoutError
from asyncio import sleep
from asyncio import create_subprocess_exec
from asyncio import Event
from asyncio import Lock
from asyncio import FIRST_COMPLETED
from asyncio import current_task

from .utils import req_str
from .i18n import _


MESSAGE_COMPLETE = MessageStatus.Value('COMPLETE')
MESSAGE_ERROR = MessageStatus.Value('ERROR')
MESSAGE_IN_PROGRESS = MessageStatus.Value('IN_PROGRESS')

ANALYSIS_INITED = AnalysisStatus.Value('ANALYSIS_INITED')
ANALYSIS_COMPLETE = AnalysisStatus.Value('ANALYSIS_COMPLETE')
ANALYSIS_ERROR = AnalysisStatus.Value('ANALYSIS_ERROR')

PERFORM_INIT = AnalysisRequest.Perform.Value('INIT')
PERFORM_RUN = AnalysisRequest.Perform.Value('RUN')
PERFORM_SAVE = AnalysisRequest.Perform.Value('SAVE')


log = logging.getLogger(__name__)


class Engine:

    class Status(Enum):
        WAITING = 0
        INITING = 1
        RUNNING = 2
        OPPING = 3  # performing operation

    def __init__(self, parent, data_path, conn_root, config, monitor=None):
        self._parent = parent
        self._data_path = data_path
        self._conn_root = conn_root
        self._config = config
        self._monitor = monitor

        allow_arbitrary_code = config.get('allow_arbitrary_code', 'true')
        self._allow_arbitrary_code = not (allow_arbitrary_code == 'false' or allow_arbitrary_code == '0')

        self._conn_path = None
        self._process = None
        self._process_stopping = None
        self._process_abandoned = None
        self._socket = None
        self._thread = None

        # if a crash happens at start up, well, that's bad
        self._at_startup = True

        self._message_id = 0

        self._running = Event()
        self._stopped = Event()
        self._stopped.set()

        # start() and stop() both leave the engine half-built partway through
        # (_conn_path is claimed before the process is spawned, but not bound
        # until after), so they mustn't overlap -- two starts racing would bind
        # the same conn path twice, leaving an engine process nothing can reach
        self._lifecycle = Lock()

        self._current_analysis = None

        # whether the engine's still to reply to the last request it was sent
        self._unanswered = False
        # whether the engine has been sent a request before it had replied to
        # the one before, and so has had an analysis interrupted
        self._interrupted = False

        self._ioloop = get_event_loop()

        self._results_queue = Queue()

        dur_limit = self._config.get('analysis_duration_limit', None)
        if dur_limit:
            dur_limit = int(dur_limit)
        self._analysis_duration_limit = dur_limit

    async def start(self):
        async with self._lifecycle:
            await self._start()

    async def _start(self):

        self._at_startup = True
        self._unanswered = False
        self._interrupted = False
        self._process_stopping = threading.Event()
        self._process_abandoned = threading.Event()

        if self._socket is not None:
            try:
                self._socket.close()
            except Exception as e:
                log.exception(e)
            self._socket = None

        self._conn_path = f'{self._conn_root}-{self._parent._next_conn_index}'
        self._parent._next_conn_index += 1

        bin_dir = 'bin' if platform.system() != 'Darwin' else 'MacOS'
        exe_dir = path.join(self._config.get('home'), bin_dir)
        exe_path = path.join(exe_dir, 'jamovi-engine')

        env = os.environ.copy()
        env['R_HOME'] = self._config.get('r_home', env.get('R_HOME', ''))
        env['R_LIBS'] = self._config.get('r_libs', env.get('R_LIBS', ''))
        env['FONTCONFIG_PATH'] = self._config.get('fontconfig_path', env.get('FONTCONFIG_PATH', ''))
        env['JAMOVI_MODULES_PATH'] = self._config.get('modules_path', env.get('JAMOVI_MODULES_PATH', ''))
        env['PATH'] = self._config.get('path', env.get('PATH', ''))

        if platform.uname().system == 'Linux':
            # plotting under linux sometimes doesn't work without this
            env['LC_ALL'] = 'en_US.UTF-8'
            # https://github.com/jamovi/jamovi/issues/801
            # https://github.com/jamovi/jamovi/issues/831

        elif platform.uname().system == 'Windows':
            # lubridate doesn't work without this
            env['TZDIR'] = f'{ env["R_HOME"] }\\share\\zoneinfo'

        con = '--con={}'.format(self._conn_path)
        pth = '--path={}'.format(self._data_path)

        try:
            if platform.uname().system == 'Windows':
                si = subprocess.STARTUPINFO()
                # makes the engine windows visible in debug mode (on windows)
                if not self._config.get('debug', False):
                    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW

                self._process = subprocess.Popen(
                    [ exe_path, con, pth ],
                    startupinfo=si,
                    stdout=None,  # stdouts seem to break things on windows
                    stderr=None,
                    env=env,
                    cwd=exe_dir)  # set the cwd to prevent picking up stray .dlls
            else:
                # stdin=PIPE, because the engines use the closing of
                # stdin to terminate themselves.
                self._process = await create_subprocess_exec(
                    exe_path, con, pth,
                    stdout=None,
                    stderr=None,
                    stdin=subprocess.PIPE,
                    env=env)

            mem_limit = self._config.get('memory_limit_engine', None)
            if mem_limit:
                if platform.uname().system == 'Linux':
                    import resource
                    try:
                        limit = int(mem_limit) * 1024 * 1024  # Mb
                        resource.prlimit(self._process.pid, resource.RLIMIT_AS, (limit, limit))
                    except ValueError:
                        raise ValueError('memory_limit_engine: bad value')
                else:
                    raise ValueError('memory_limit_engine is unavailable on systems other than linux')

            if self._monitor is not None:
                self._monitor.monitor(self._process)

            self._socket = nanomsg.Socket(nanomsg.PAIR)
            self._socket._set_recv_timeout(500)

            # max size of nanomsg messages ... default was 1Mb under macOS
            self._socket.set_int_option(nanomsg.SOL_SOCKET, nanomsg.RCVMAXSIZE, 4 * 1024 * 1024)
            self._socket.bind(self._conn_path)

            # need a separate thread for nanomsg :/
            self._thread = threading.Thread(target=self._run_loop, args=(
                self._socket,
                self._process,
                self._process_stopping,
                self._process_abandoned))
            self._thread.start()

            self._stopped.clear()
            self._running.set()

        except Exception as e:
            log.exception(e)
            self._parent._notify_engine_event({
                'type': 'error',
                'message': 'Engine process could not be started',
                'cause': str(e),
            })

    async def stop(self):
        async with self._lifecycle:
            await self._stop()

    async def _stop(self):

        log.debug('Stopping engine (2)')

        self._running.clear()  # so it isn't sent anything more

        self._message_id += 1

        request = AnalysisRequest()
        request.restartEngines = True

        message = ComsMessage()
        message.id = self._message_id
        message.payload = request.SerializeToString()
        message.payloadType = 'AnalysisRequest'

        self._process_stopping.set()

        # send a message to end the engine
        self._socket.send(message.SerializeToString())

        try:
            await wait_for(self._stopped.wait(), 1)
        except TimeoutError:
            pass
        else:
            log.debug('Engine stopped')
            return

        log.debug('Terminating engine')
        try:
            self._process.terminate()
        except ProcessLookupError:
            pass  # already terminated
        except Exception as e:
            log.exception(e)

        try:
            await wait_for(self._stopped.wait(), 1)
        except TimeoutError:
            pass
        else:
            log.debug('Terminated engine')
            return

        # kill and abandon the engine process
        log.debug('Killing engine')

        try:
            log.debug('Trying socket close')
            self._socket.close()
            log.debug('Socket closed')
        except Exception as e:
            log.debug('Socket close failed')
            log.exception(e)

        self._process_abandoned.set()
        try:
            self._process.kill()
        except ProcessLookupError:
            pass  # already terminated
        except Exception as e:
            log.exception(e)

        # in the end, if we still can't kill the process
        # then we've got to move on
        self._notify_process_ended()
        log.debug('Abandoned the engine process')

    @property
    def is_busy(self):
        """whether the engine's yet to reply to the last request it was sent. it
        can still be working on it, even when it's no longer wanted"""
        return self._unanswered

    async def run(self, request, results_stream):

        if request.arbitraryCode and not self._allow_arbitrary_code:
            error = self._create_error_response(
                request,
                _('Analyses which execute arbitrary code are not permitted in this session.'))
            results_stream.set_result(error)
            return

        if self._current_analysis is not None and not self._current_analysis.done():
            self._current_analysis.cancel()

        self._current_analysis = current_task()

        await self._running.wait()

        run_id = self._send(request)

        results_received = create_task(self._results_queue.get())
        engine_stopped = create_task(self._stopped.wait())

        waiting_for = { results_stream }

        timeout = None
        if self._analysis_duration_limit is not None:
            timeout = create_task(sleep(self._analysis_duration_limit))
            waiting_for.add(timeout)

        # if the engine stops, it mightn't be this analysis' doing. the engine
        # ends itself if an earlier one carries on after it's interrupted, for
        # example. so the request's sent once more, to the engine's replacement
        try_again = run_id is None or self._interrupted

        try:
            complete = False

            while not complete:
                await wait(
                    waiting_for | { results_received, engine_stopped },
                    return_when=FIRST_COMPLETED)

                if results_stream.done():
                    break

                elif results_received.done():

                    results, complete = results_received.result()

                    if (request.instanceId == results.instanceId
                            and request.analysisId == results.analysisId
                            and run_id == results.revision):

                        results.revision = request.revision

                        if complete:
                            self._unanswered = False
                            results_stream.set_result(results)
                        else:
                            results_stream.write(results)
                    else:
                        complete = False

                    if not complete:
                        results_received = create_task(self._results_queue.get())

                elif timeout is not None and timeout.done():

                    log.debug('%s %s', 'timedout', req_str(request))

                    create_task(self.restart())
                    results_stream.set_result(self._create_error_response(
                        request,
                        _('This analysis has exceeded the current time limits and has been terminated.')))
                    break

                elif engine_stopped.done() and try_again:

                    log.debug('%s %s', 'trying again', req_str(request))

                    try_again = False
                    await self._running.wait()
                    run_id = self._send(request)
                    engine_stopped = create_task(self._stopped.wait())

                elif engine_stopped.done():

                    log.debug('%s %s', 'crashed', req_str(request))

                    results_stream.set_result(self._create_error_response(
                        request,
                        _('This analysis has terminated, likely due to hitting a resource limit.')))
                    break

        except CancelledError:
            raise
        except Exception as e:
            log.exception(e)
        finally:
            results_received.cancel()
            engine_stopped.cancel()
            if timeout is not None:
                timeout.cancel()

    def _send(self, request):
        """sends the request to the engine, and returns the revision it's given
        there, or None if it couldn't be sent"""

        request.restartEngines = False  # unset in case of malicious actor

        # the engine gives each reply the revision of its request, but when the
        # data changes, an analysis is run again at the same revision. so it's
        # sent a number of its own for one, or a late reply to an earlier
        # request would be taken for the reply to this one
        self._message_id += 1
        run_id = self._message_id
        numbered = AnalysisRequest()
        numbered.CopyFrom(request)
        numbered.revision = run_id

        message = ComsMessage()
        message.id = run_id
        message.payload = numbered.SerializeToString()
        message.payloadType = 'AnalysisRequest'

        try:
            self._socket.send(message.SerializeToString())
        except nanomsg.NanoMsgAPIError as e:
            # the engine has just stopped, and _on_terminated() is about to
            # be called
            log.debug('%s %s', 'could not send', e)
            return None

        # now we've sent a request, if the engine crashes, we'll
        # attribute it to the analysis
        self._at_startup = False

        if self._unanswered:
            self._interrupted = True
        self._unanswered = True

        return run_id

    async def restart(self):
        async with self._lifecycle:
            # any start already in flight has finished by now, so _running
            # reflects whether there's actually an engine to stop
            if self._running.is_set():
                log.info('Stopping engine')
                await self._stop()
            log.info('Restarting engine')
            await self._start()

    def _notify_process_ended(self):
        self._running.clear()
        self._stopped.set()

    def _run_loop(self, socket, process, stopping_flag, abandoned_flag):
        parent = threading.main_thread()

        try:
            while parent.is_alive():
                try:
                    bytes = socket.recv()

                    message = ComsMessage()
                    message.ParseFromString(bytes)
                    complete = (message.status != MESSAGE_IN_PROGRESS)

                    results = AnalysisResponse()
                    results.ParseFromString(message.payload)

                    try:
                        self._ioloop.call_soon_threadsafe(self._results_queue.put_nowait, (results, complete))
                    except RuntimeError:
                        # loop already closed during shutdown -- nothing to deliver
                        break

                except nanomsg.NanoMsgAPIError as e:
                    if e.errno != nanomsg.ETIMEDOUT and e.errno != nanomsg.EAGAIN:
                        raise e

                if abandoned_flag.is_set():
                    break
                if isinstance(process, subprocess.Popen):
                    process.poll()
                if process.returncode is not None:
                    break
        except nanomsg.NanoMsgAPIError as e:
            # we expect this exception if the process is stopping
            if not stopping_flag.is_set():
                raise e
        finally:
            try:
                self._ioloop.call_soon_threadsafe(self._on_terminated, process.returncode, stopping_flag, abandoned_flag)
            except RuntimeError:
                # loop already closed during shutdown -- nothing to notify
                pass
            try:
                socket.close()
            except nanomsg.NanoMsgAPIError:
                # socket may already be closed (e.g. by stop() to unblock recv,
                # or by nn_term during shutdown) -- a double close raises here
                pass

    def _on_terminated(self, return_code, stopping_flag, abandoned_flag):
        if abandoned_flag.is_set():
            return
        self._notify_process_ended()

        if stopping_flag.is_set():
            return  # intentional stop

        if self._current_analysis is None or self._current_analysis.done():
            # spontaneous crash ... not caused by an analysis
            log.error('Engine crash (spontaneous) with exit code {}\n'.format(return_code))
            if self._at_startup:
                # if the engine crashes at start up, we're in trouble
                # this probably means the service isn't viable
                self._parent._notify_engine_event({
                    'type': 'error',
                    'message': 'Engine process terminated',
                    'cause': 'Exit code: {}'.format(return_code),
                })
                return

        # this isn't left to run(), because that's cancelled when there's another
        # request, and the engine would be left stopped
        create_task(self.restart())

    def _create_error_response(self, request, message):
        results = AnalysisResponse()
        results.instanceId = request.instanceId
        results.analysisId = request.analysisId
        results.name = request.name
        results.ns = request.ns
        results.options.CopyFrom(request.options)
        results.status = ANALYSIS_ERROR
        results.revision = request.revision
        results.version = 0

        results.results.name = request.name
        results.results.title = request.name
        results.results.status = ANALYSIS_ERROR
        results.results.error.message = message

        item = results.results.group.elements.add()
        item.preformatted = ''

        return results

    def __del__(self):
        if self._process is not None:
            self._process.terminate()
