
import sys
import signal
from http.client import HTTPConnection
import asyncio

from .server import Server
from .utils import conf

import logging
import webbrowser
import platform


# debug can be specified with --debug, or with JAMOVI_DEBUG (or env.conf)
debug = '--debug' in sys.argv or conf.get('debug', False) not in (False, '', '0', 'false', 'False')

log = logging.getLogger('jamovi')
if not sys.executable.endswith('pythonw.exe'):
    formatter = logging.Formatter('%(asctime)s - %(name)s - %(message)s')
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(formatter)
    log.addHandler(handler)
    log.setLevel(logging.DEBUG if debug else logging.INFO)


mem_limit = conf.get('memory_limit_session', None)
if mem_limit:
    if platform.uname().system == 'Linux':
        import resource
        try:
            limit = int(mem_limit) * 1024 * 1024  # Mb
            resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
        except ValueError as e:
            raise ValueError('memory_limit_session: bad value') from e
        log.info('Applying session memory limit %s Mb', mem_limit)
    else:
        raise ValueError('memory_limit_session is unavailable on systems other than linux')

# import os.path
# logpath = os.path.expanduser('~/jamovi-log.txt')
# handler = logging.FileHandler(logpath)
# log.addHandler(logpath)

async def main():  # run down below()

    try:
        port = int(sys.argv[1])
    except (IndexError, ValueError):
        port = 41337

    session_id = conf.get('session_id', None)

    stdin_slave = '--stdin-slave' in sys.argv
    start_wb = '--start-wb' in sys.argv

    conf.set('devel', '--devel' in sys.argv)
    conf.set('debug', debug)

    if '--if=*' in sys.argv:
        bind_host = ''
    else:
        bind_host = '127.0.0.1'

    dev_server = conf.get('dev_server')

    for arg in sys.argv:
        if arg.startswith('--task-queue-url='):
            task_queue_url = arg.split('=')[1]
            conf.set('task_queue_url', task_queue_url)
        elif arg.startswith('--spool='):
            spool_path = arg.split('=')[1]
            conf.set('spool_path', spool_path)
        elif arg.startswith('--session-id='):
            session_id = arg.split('=')[1]
        elif arg.startswith('--dev-server='):
            _, dev_server = arg.split('=')

    sys.stdout.write('jamovi\nversion: 0.0.0\ncli:     0.0.0\n')
    sys.stdout.flush()

    already_running = False

    if port != 0:
        # check to see if already running
        try:
            conn = HTTPConnection('127.0.0.1', port, .2)
            conn.request('GET', '/version')
            res = conn.getresponse()
            already_running = res.status == 200
        except OSError:
            already_running = False

    if not already_running:
        server = Server(
            bind_host=bind_host,
            session_id=session_id,
            stdin_slave=stdin_slave,
            debug=debug,
            dev_server=dev_server)

        server.start()
        signal.signal(signal.SIGTERM, lambda _, __: server.stop())

        port_a, port_b, port_c, access_key = await server.ports_opened
        sys.stdout.write(f'ports: {port_a}, {port_b}, {port_c}, access_key: {access_key}\n')
    else:
        sys.stdout.write('server already running\n')
        port_a, port_b, port_c = port, port + 1, port + 2
        sys.stdout.write(f'ports: {port_a}, {port_b}, {port_c}\n')

    sys.stdout.flush()

    if start_wb:
        print('starting web browser')
        webbrowser.open('http://127.0.0.1:' + str(port_a))

    if not already_running:
        await server.wait_ended()


if __name__ == '__main__':
    asyncio.run(main())
