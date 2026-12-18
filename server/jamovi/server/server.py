
import sys
import os
import uuid
import mimetypes
import re
import json
import logging
import threading
import socket
import asyncio
from asyncio import create_task
from urllib.parse import urlparse, quote
from tempfile import NamedTemporaryFile, TemporaryDirectory, gettempdir
from shutil import rmtree

from aiohttp import web

from .clientconnection import client_connection_handler
from .session import Session
from .utils import conf
from .appinfo import app_info
from jamovi.core import Dirs
from .i18n import _
from .webhandlers import make_single_file_handler, make_static_dir_handler
from .webhandlers import make_forward, make_host_dispatch_middleware, path_within
from .uploads import read_upload_form, UploadTooLargeError
from .sessionfiles import TooLargeError
from .exceptions import FileExistsException, UserException

log = logging.getLogger(__name__)

CLIENT_MAX_SIZE = 100 * 1024 * 1024


access_key = conf.get('access_key', None)
access_key_generated = False

if access_key is None:
    access_key = uuid.uuid4().hex
    access_key_generated = True
    conf.set('access_key', access_key)

# where uploads are written to, and (in cloud mode) the only place local
# paths may be opened from -- so a directory of its own, not the temp root
if conf.get('upload_path', None) is None:
    conf.set('upload_path', os.path.join(gettempdir(), 'jamovi-uploads'))


# Route handler class

def content_disposition(filename: str) -> str:
    # an attachment header for a name we don't control: no header-breaking
    # or quote-breaking characters in the plain filename (an ascii fallback),
    # with the real name percent-encoded per rfc 5987 for browsers that read it
    filename = filename.replace('\r', '').replace('\n', '')
    fallback = filename.encode('ascii', 'replace').decode('ascii').replace('"', '').replace('\\', '')
    encoded = quote(filename, safe='')
    return f'attachment; filename="{ fallback }"; filename*=UTF-8\'\'{ encoded }'


def _opened(instance_id: str) -> str:
    # the last line of a successful open
    return json.dumps({ 'status': 'OK', 'instanceId': instance_id }) + '\n'


async def _listen(runner: web.AppRunner, host: str, port: int) -> None:
    if host == '' and port == 0:
        # asyncio would pick one port for ipv4, and another for ipv6. we only
        # announce one, so it has to be the same for both
        with socket.socket() as sock:
            sock.bind((host, port))
            port = sock.getsockname()[1]
    await web.TCPSite(runner, host, port).start()


class _Handlers:
    """All aiohttp route handlers, grouped by the session and config they share."""

    def __init__(self, session, client_path: str, assets_path: str, i18n_path: str,
                 dev_server: str | None, cache_headers: dict, server):
        self._session = session
        self._client_path = client_path
        self._assets_path = assets_path
        self._i18n_path = i18n_path
        self._dev_server = dev_server
        self._cache_headers = cache_headers
        self._server = server  # for _pdfify and _roots
        self._i18n_manifest_cache: dict = {}
        self._download_real_path = os.path.realpath(session.session_path)

    # -- auth -----------------------------------------------------------------

    def _auth_error(self, request: web.Request) -> web.Response | None:
        key_required = conf.get('access_key', '')
        if not key_required:
            return None
        key_provided = request.cookies.get('access_key')
        if key_provided is None:
            return web.Response(content_type='text/plain',
                text=f'{{"status":"error","message":{json.dumps(_("Authentication required"))}}}\n')
        if key_provided != key_required:
            return web.Response(content_type='text/plain',
                text=f'{{"status":"error","message":{json.dumps(_("Authentication failure"))}}}\n')
        return None

    def _own_origin(self, handler):
        """a handler for requests from our own pages, or from outside a browser"""
        async def checked(request: web.Request) -> web.StreamResponse:
            origin = request.headers.get('Origin')
            if origin is not None:
                hosts = [ request.host ]
                if self._server._roots:
                    hosts.append(self._server._roots[0].split('/')[0])
                if urlparse(origin).netloc not in hosts:
                    raise web.HTTPForbidden()
            return await handler(request)
        return checked

    def _client_only(self, handler):
        """as _own_origin(), and with the access key, where there is one"""
        async def checked(request: web.Request) -> web.StreamResponse:
            if self._auth_error(request) is not None:
                raise web.HTTPUnauthorized()
            return await handler(request)
        return self._own_origin(checked)

    # -- simple ---------------------------------------------------------------

    async def version(self, _: web.Request) -> web.Response:
        return web.Response(text=app_info.version)

    async def config_js(self, _: web.Request) -> web.Response:
        r = self._server._roots
        js = f'window.config = {{"client":{{"roots":["{r[0]}","{r[1]}","{r[2]}"]}}}}'
        return web.Response(text=js, content_type='application/javascript')

    async def datasets(self, _: web.Request) -> web.Response:
        rows = [
            {
                'id': id,
                'title': inst.project.title,
                'buffer': inst._buffer_path,
                'rowCount': inst.project.get_dataset().row_count,
                'columnCount': inst.project.get_dataset().column_count,
            }
            for id, inst in self._session.items()
            if inst.project.has_datasets
        ]
        return web.Response(text=json.dumps(rows), content_type='application/json',
            headers={'Cache-Control': 'private, no-store, must-revalidate, max-age=0'})

    async def settings(self, request: web.Request) -> web.Response:
        self._session.apply_settings(json.loads((await request.read()).decode('utf-8')))
        return web.Response(status=200)

    async def end(self, _: web.Request) -> web.Response:
        self._session.stop()
        return web.Response(status=200)

    # -- open / save ----------------------------------------------------------

    async def entry(self, request: web.Request) -> web.Response:
        required_key = conf.get('access_key', '')
        if required_key:
            provided_key = request.rel_url.query.get('access_key')
            if provided_key is None:
                return web.Response(status=401, content_type='text/html',
                    text='<h1>access key required</h1>'
                         '<p>You must append ?access_key=... onto your URL</p>')
            if provided_key != required_key:
                return web.Response(status=401, content_type='text/html',
                    text='<h1>auth failed</h1><p>provided access key is not correct</p>')

        instance = await self._session.create()
        query = f'?{request.query_string}' if request.query_string else ''
        exc = web.HTTPFound(location=f'{instance.id}/{query}')
        if required_key:
            exc.set_cookie('access_key', provided_key)
        raise exc

    async def open_get(self, request: web.Request) -> web.Response:
        err = self._auth_error(request)
        if err is not None:
            return err

        instance_id = request.match_info.get('instance_id')
        instance = None
        url = request.rel_url.query.get('url', '')
        self._session.set_language(request.headers.get('Accept-Language', 'en'))

        if instance_id:
            instance = self._session.get(instance_id)
            if instance is None:
                return web.Response(content_type='text/plain',
                    text=f'{{"status":"terminated",'
                         f'"message":{json.dumps(_("This data set is no longer available"))}}}')
            if url == '' and instance.project.has_datasets:
                return web.Response(status=204)

        title = request.rel_url.query.get('title')
        is_temp = 'temp' in request.rel_url.query
        ext = None
        filename = request.rel_url.query.get('filename')
        if filename:
            name, dot_ext = os.path.splitext(filename)
            if dot_ext:
                ext = dot_ext[1:].lower()
            if title is None:
                title = name

        parts = []
        try:
            if instance is None:
                instance = await self._session.create()
            stream = instance.open(url, title, is_temp, ext)
            async for progress in stream:
                p, n = progress
                parts.append(f'{{"status":"in-progress","p":{p},"n":{n}}}\n')
            await stream
        except Exception as e:
            log.exception(e)
            message = str(e) or type(e).__name__
            parts.append(f'{{"status":"error","message":{json.dumps(message)}}}\n')
        else:
            parts.append(_opened(instance.id))

        return web.Response(content_type='text/plain', text=''.join(parts))

    async def _instance_for_open(self, options: dict):
        # the instance to open into, and whether it's open already
        try:
            from .extras import instance_for_open
        except ImportError:
            return await self._session.create(), False
        return await instance_for_open(self._session, options)

    async def open_post(self, request: web.Request) -> web.StreamResponse:
        err = self._auth_error(request)
        if err is not None:
            return err

        # in cloud mode, local paths must be inside upload_path
        upload_path = conf.get('upload_path')
        os.makedirs(upload_path, exist_ok=True)
        try:
            fields, files = await read_upload_form(request, upload_path)
        except ValueError:
            return web.Response(status=400, text='400: Bad Request')

        options: dict = {}
        try:
            options_dict = json.loads(fields.get('options', '{}'))
            if isinstance(options_dict, dict):
                options = options_dict
        except ValueError:
            pass

        file_path: str
        file_title = None
        file_ext = None
        is_temp = False
        remove_after = False

        if files:
            uploaded = files[0]
            file_path = uploaded.path
            file_title, dot_ext = os.path.splitext(uploaded.filename)
            file_ext = dot_ext[1:] if dot_ext else None
            is_temp = True
            if uploaded.ours:
                remove_after = True  # it's our temp file
            else:
                # an upload accelerator's copy, in upload_path, is ours to
                # remove once read too. anything outside it is someone's own
                # file, and is left alone
                real = os.path.realpath(uploaded.path)
                root = os.path.realpath(upload_path)
                try:
                    remove_after = os.path.commonpath([root, real]) == root
                except ValueError:
                    remove_after = False  # different drives on windows
        elif 'path' in options:
            file_path = options['path']
            is_temp = options.get('temp', False) is not False
            file_title = options.get('title')
            file_ext = options.get('ext')
        else:
            return web.Response(status=400, text='400: Bad Request')

        self._session.set_language(request.headers.get('Accept-Language', 'en'))

        resp = web.StreamResponse(headers={'Content-Type': 'text/plain'})
        await resp.prepare(request)
        try:
            instance, is_open = await self._instance_for_open(options)
            if is_open:
                if remove_after:
                    os.remove(file_path)
                await resp.write(_opened(instance.id).encode())
                await resp.write_eof()
                return resp
            stream = instance.open(
                file_path, title=file_title, is_temp=is_temp,
                ext=file_ext, options=options, remove_after=remove_after,
            )
            async for progress in stream:
                p, n = progress
                await resp.write(f'{{"status":"in-progress","p":{p},"n":{n}}}\n'.encode())
            await stream
        except Exception as e:
            log.exception(e)
            message = str(e) or type(e).__name__
            await resp.write(f'{{"status":"error","message":{json.dumps(message)}}}\n'.encode())
        else:
            await resp.write(_opened(instance.id).encode())
        await resp.write_eof()
        return resp

    async def save(self, request: web.Request) -> web.StreamResponse:
        instance_id = request.match_info['instance_id']
        instance = self._session.get(instance_id)
        if instance is None:
            return web.Response(status=404, text='404: Not Found')

        options: dict = {}
        data = await request.post()
        options_raw = data.get('options', '{}')
        if isinstance(options_raw, str):
            try:
                options_dict = json.loads(options_raw)
                if isinstance(options_dict, dict):
                    options = options_dict
            except ValueError:
                pass

        if 'content' in data:
            field = data['content']
            if isinstance(field, web.FileField):
                options['content'] = field.file.read()
            elif isinstance(field, str):
                options['content'] = field

        # svgs harvested from the results view, keyed by the part they
        # belong to. see Instance._assign_svgs()
        svgs: dict = {}
        for key, field in data.items():
            if not key.startswith('svg:'):
                continue
            part = key[4:]
            if isinstance(field, web.FileField):
                svgs[part] = field.file.read()
            elif isinstance(field, str):
                svgs[part] = field.encode('utf-8')
        if svgs:
            options['svgs'] = svgs

        resp = web.StreamResponse(headers={'Content-Type': 'text/plain'})
        await resp.prepare(request)

        result: dict
        try:
            stream = instance.save(options)
            async for progress in stream:
                p, n = progress
                await resp.write(f'{{"status":"in-progress","p":{p},"n":{n}}}\n'.encode())
            result = {'status': 'OK'}
            result.update(await stream)
        except FileExistsException:
            result = {'status': 'error', 'code': 'file-exists'}
        except UserException as e:
            result = {'status': 'error', 'message': e.cause}

        await resp.write(json.dumps(result).encode())
        await resp.write_eof()
        return resp

    async def upload(self, request: web.Request) -> web.Response:
        # files chosen for a 'File' analysis option. they go into the
        # session temp dir, which the engine can also read, named by their
        # content (see sessionfiles.py); the client gets back { id, filename }
        # for each. a file arrives either as a body (a browser), or as a
        # file.path/file.name pair: from an upload accelerator that has
        # already written it into upload_path, or, under electron, the path
        # the user chose in the native dialog -- which is only honoured where
        # opening local files is allowed
        instance_id = request.match_info['instance_id']
        instance = self._session.get(instance_id)
        if instance is None:
            return web.Response(status=404, text='404: Not Found')

        session_files = instance.session_files

        def too_large():
            return web.json_response({ 'message': instance.file_storage_message() }, status=413)

        try:
            _unused, uploaded = await read_upload_form(request, session_files.dir, max_bytes=instance.file_storage_headroom())
        except UploadTooLargeError:
            return too_large()
        except ValueError:
            return web.Response(status=400, text='400: Bad Request')

        upload_path = os.path.realpath(conf.get('upload_path'))
        files: list[dict] = []
        try:
            for f in uploaded:
                if f.ours:
                    file_id = session_files.adopt(f.path, f.sha256, f.filename)
                else:
                    real = os.path.realpath(f.path)
                    try:
                        under_upload_path = os.path.commonpath([upload_path, real]) == upload_path
                    except ValueError:
                        under_upload_path = False  # different drives on windows
                    if under_upload_path:
                        move_source = True  # the accelerator's copy, no longer needed
                    elif instance.perms.open.local:
                        move_source = False  # the user's own file
                    else:
                        return web.Response(status=403, text='403: Forbidden')
                    try:
                        file_id = session_files.add_path(real, f.filename, max_bytes=instance.file_storage_headroom(), move=move_source)
                    except FileNotFoundError:
                        return web.Response(status=404, text='404: Not Found')
                    except TooLargeError:
                        if move_source:
                            os.remove(real)  # the accelerator's copy isn't needed either way
                        raise
                files.append({ 'id': file_id, 'filename': f.filename })
        except TooLargeError:
            return too_large()

        return web.json_response(files)

    # -- resources / modules --------------------------------------------------

    async def resource(self, request: web.Request) -> web.Response:
        instance_id = request.match_info['instance_id']
        resource_id = request.match_info['resource_id']
        instance = self._session.get(instance_id)
        if instance is None:
            return web.Response(status=404, content_type='text/html',
                text=f'<h1>404</h1>instance {instance_id} could not be found')

        resource_path = path_within(instance.instance_path, resource_id)
        if resource_path is None:
            return web.Response(status=404, content_type='text/html', text='<h1>404</h1>')

        ct, enc = mimetypes.guess_type(resource_id)
        headers = {}
        if enc:
            headers['Content-Encoding'] = enc

        if conf.get('xaccel_use', '0') != '0':
            xaccel_root = conf.get('xaccel_root')
            headers['X-Accel-Redirect'] = f'/{xaccel_root}/{instance_id}/{resource_id}'
            return web.Response(content_type=ct or 'application/octet-stream', headers=headers)

        if not os.path.isfile(resource_path):
            return web.Response(status=404, content_type='text/html', text='<h1>404</h1>')

        headers['Cache-Control'] = 'private, no-cache, must-revalidate, max-age=0'
        with open(resource_path, 'rb') as f:
            body = f.read()
        return web.Response(body=body, content_type=ct or 'application/octet-stream',
                            headers=headers)

    async def module_asset(self, request: web.Request) -> web.Response:
        instance_id = request.match_info['instance_id']
        analysis_id = request.match_info['analysis_id']
        path = request.match_info['path']
        instance = self._session.get(instance_id)
        if instance is None:
            return web.Response(status=404, content_type='text/html',
                text=f'<h1>404</h1>instance {instance_id} could not be found')

        analysis = instance.analyses.get(int(analysis_id))
        module_name = analysis.ns
        module_path = self._session.modules.get(module_name).path
        asset_path = path_within(os.path.join(module_path, 'R', analysis.ns), path)
        if asset_path is None or not os.path.isfile(asset_path):
            return web.Response(status=404, content_type='text/html', text='<h1>404</h1>')

        ct, enc = mimetypes.guess_type(asset_path)
        headers = {'Cache-Control': 'private, no-cache, must-revalidate, max-age=0'}
        if enc:
            headers['Content-Encoding'] = enc
        with open(asset_path, 'rb') as f:
            body = f.read()
        return web.Response(body=body, content_type=ct or 'application/octet-stream',
                            headers=headers)

    async def module_i18n(self, request: web.Request) -> web.Response:
        module_name = request.match_info['module_name']
        code = request.match_info['code']
        try:
            module_path = self._session.modules.get(module_name).path
            defn_path = path_within(os.path.join(module_path, 'R', module_name, 'i18n'), f'{code}.json')
            if defn_path is None:
                raise FileNotFoundError(code)
            with open(defn_path, 'rb') as f:
                body = f.read()
        except (KeyError, FileNotFoundError) as e:
            return web.Response(status=404, content_type='text/html', text=f'<h1>404</h1>{e}')
        return web.Response(body=body, content_type='application/json',
            headers={'Cache-Control': 'private, no-store, must-revalidate, max-age=0'})

    async def module_doc(self, request: web.Request) -> web.StreamResponse:
        module_name = request.match_info['module_name']
        path = request.match_info['path'] or 'index.md'
        try:
            module_path = self._session.modules.get(module_name).path
        except KeyError as e:
            return web.Response(status=404, content_type='text/html', text=f'<h1>404</h1>{e}')

        docs_path = os.path.realpath(os.path.join(module_path, 'docs'))
        doc_path = os.path.realpath(os.path.join(docs_path, path))

        # docs contain relative links, so the paths which arrive here can
        # contain .. -- resolve them, and require the result to still be
        # inside the docs dir
        if not doc_path.startswith(docs_path + os.sep):
            return web.Response(status=403, content_type='text/html',
                text='<h1>403</h1>verboten')

        # this is the app's origin, so only markdown is served: anything a
        # module ships that a browser would render as a page (.html, .svg,
        # ...) would otherwise run as the app
        if not doc_path.endswith('.md'):
            return web.Response(status=404, content_type='text/html',
                text='<h1>404</h1>')

        headers = {'Content-Type': 'text/markdown; charset=utf-8',
                   'Cache-Control': 'private, no-cache, must-revalidate, max-age=0',
                   # and should the browser render it regardless, it can't
                   # run script, nor load anything
                   'X-Content-Type-Options': 'nosniff',
                   'Content-Security-Policy': "sandbox; default-src 'none'"}

        # FileResponse performs the stat() and the reads in a thread, and
        # 404s for us if the doc isn't there
        return web.FileResponse(doc_path, headers=headers)

    async def module_descriptor(self, request: web.Request) -> web.Response:
        module_name = request.match_info['module_name']
        try:
            module_path = self._session.modules.get(module_name).path
            defn_path = os.path.join(module_path, 'jamovi-full.yaml')
            with open(defn_path, 'rb') as f:
                body = f.read()
        except (KeyError, FileNotFoundError) as e:
            return web.Response(status=404, content_type='text/html', text=f'<h1>404</h1>{e}')
        return web.Response(body=body, content_type='text/yaml')

    async def module_menu_icon(self, request: web.Request) -> web.Response:
        module_name = request.match_info['module_name']
        group = request.match_info['group']
        try:
            module = self._session.modules.get(module_name)
            module_path = os.path.realpath(module.path)
            icon_path = os.path.realpath(os.path.join(module_path, module.menu_icons[group]))
            if os.path.commonpath([module_path, icon_path]) != module_path:
                raise web.HTTPForbidden()
            with open(icon_path, 'rb') as f:
                body = f.read()
        except (KeyError, FileNotFoundError) as e:
            return web.Response(status=404, content_type='text/html', text=f'<h1>404</h1>{e}')
        headers = {
            # icons are only ever displayed as css background images, but a
            # restrictive csp stops a module's svg running script if it's
            # navigated to directly
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-cache',
        }
        return web.Response(body=body, content_type='image/svg+xml', headers=headers)

    async def analysis_descriptor(self, request: web.Request) -> web.Response:
        module_name = request.match_info['module_name']
        analysis_name = request.match_info['analysis_name']
        part = request.match_info.get('part') or 'js'
        try:
            module_path = self._session.modules.get(module_name).path
            if part in ('js', 'js.map'):  # the ui, and its sourcemap
                path = os.path.join(module_path, 'ui', analysis_name.lower() + '.' + part)
            else:
                path = os.path.join(module_path, 'analyses', analysis_name.lower() + '.' + part)
            path = os.path.realpath(path)
            with open(path, 'rb') as f:
                body = f.read()
        except (KeyError, FileNotFoundError) as e:
            return web.Response(status=404, content_type='text/html', text=f'<h1>404</h1>{e}')
        return web.Response(body=body, content_type='text/plain')

    async def pdf(self, request: web.Request) -> web.Response:
        body = await request.read()
        with NamedTemporaryFile(suffix='.html', delete=False) as f:
            f.write(body)
            html_path = f.name
        try:
            pdf_path = await self._server._pdfify(html_path)
            with open(pdf_path, 'rb') as f:
                content = f.read()
            return web.Response(body=content, content_type='application/pdf')
        except Exception as e:
            return web.Response(status=500, text=str(e))
        finally:
            try:
                os.remove(html_path)
            except OSError:
                pass

    async def i18n_manifest(self, _: web.Request) -> web.Response:
        if 'data' not in self._i18n_manifest_cache:
            with open(os.path.join(self._i18n_path, 'manifest.json'), encoding='utf-8') as f:
                self._i18n_manifest_cache['data'] = json.load(f)
        manifest = self._i18n_manifest_cache['data']
        current = self._session.get_language()
        if current:
            manifest = dict(manifest)
            manifest['current'] = current
        return web.Response(text=json.dumps(manifest), content_type='application/json')

    async def download(self, request: web.Request) -> web.Response:
        path = request.match_info['path']
        filepath = os.path.realpath(os.path.join(self._download_real_path, path))
        if not filepath.startswith(self._download_real_path):
            raise web.HTTPForbidden()
        if not os.path.isfile(filepath):
            raise web.HTTPNotFound()
        ct, enc = mimetypes.guess_type(filepath)
        filename = request.rel_url.query.get('filename') or os.path.basename(filepath)
        # always an attachment: this is served on the app's origin, and an
        # .html export rendered inline there would run as the app
        headers = {
            'Content-Disposition': content_disposition(filename),
            'X-Content-Type-Options': 'nosniff',
        }
        if enc:
            headers['Content-Encoding'] = enc
        with open(filepath, 'rb') as f:
            body = f.read()
        return web.Response(body=body, content_type=ct or 'application/octet-stream',
                            headers=headers)

    async def download_temp(self, request: web.Request) -> web.Response:
        # a file produced by an analysis 'openExternal' action. it lives in
        # the 'external' subdir of session temp (where jmvcore puts it; the
        # rest of session temp, i.e. File option uploads, isn't reachable
        # here) and is one-shot: the client fetches it once, to download or
        # to hand to the OS, and it's removed once served so it doesn't
        # count against the session's file storage cap
        instance_id = request.match_info['instance_id']
        instance = self._session.get(instance_id)
        if instance is None:
            raise web.HTTPNotFound()
        if instance.perms.save.download is False:
            raise web.HTTPForbidden()

        external_real_path = os.path.realpath(os.path.join(self._session.session_temp, 'external'))
        filepath = os.path.realpath(os.path.join(external_real_path, request.match_info['filename']))
        if os.path.dirname(filepath) != external_real_path:
            raise web.HTTPForbidden()
        if not os.path.isfile(filepath):
            raise web.HTTPNotFound()

        filename = request.rel_url.query.get('filename') or os.path.basename(filepath)
        ct, enc = mimetypes.guess_type(filename)
        headers = {
            # 'attachment' is load-bearing: the browser client fetches this
            # in a hidden iframe, and this is what stops, say, an .html from
            # being rendered same-origin with the app. nosniff likewise
            'Content-Disposition': content_disposition(filename),
            'X-Content-Type-Options': 'nosniff',
        }
        if enc:
            headers['Content-Encoding'] = enc
        with open(filepath, 'rb') as f:
            body = f.read()
        try:
            os.remove(filepath)
        except OSError:
            pass
        return web.Response(body=body, content_type=ct or 'application/octet-stream',
                            headers=headers)

    async def websocket(self, request: web.Request) -> web.WebSocketResponse:
        return await client_connection_handler(request, self._session)

    # -- route registration ---------------------------------------------------

    def add_main_routes(self, router: web.UrlDispatcher):
        ch = self._cache_headers
        cp = self._client_path
        ap = self._assets_path
        ds = self._dev_server

        router.add_get('/', self.entry)
        router.add_get('/config.js', self.config_js)
        # (open answers a missing key itself)
        router.add_get('/open', self._own_origin(self.open_get))
        router.add_post('/open', self._own_origin(self.open_post))
        router.add_post('/settings', self._client_only(self.settings))
        router.add_post('/end', self._client_only(self.end))
        router.add_get('/version', self.version)
        router.add_get(r'/{instance_id:[a-f0-9-]+}/open', self._own_origin(self.open_get))
        router.add_post(r'/{instance_id:[a-f0-9-]+}/open', self._own_origin(self.open_post))
        router.add_post(r'/{instance_id:[a-f0-9-]+}/save', self._client_only(self.save))
        router.add_post(r'/{instance_id:[a-f0-9-]+}/upload', self._client_only(self.upload))
        router.add_get(r'/{instance_id:[a-f0-9-]+}/coms', self._client_only(self.websocket))
        router.add_get(r'/{path:[a-f0-9-]+/dl/.+}', self._client_only(self.download))
        router.add_get(r'/{instance_id:[a-f0-9-]+}/temp/{filename:[^/]+}', self._client_only(self.download_temp))
        router.add_get(r'/modules/{module_name:[0-9a-zA-Z]+}', self.module_descriptor)
        router.add_get(
            r'/modules/{module_name:[0-9a-zA-Z]+}/i18n/{code:.+}',
            self.module_i18n)
        router.add_get(
            r'/modules/{module_name:[0-9a-zA-Z]+}/docs/{path:.*}',
            self.module_doc)
        router.add_get(
            r'/modules/{module_name:[0-9a-zA-Z]+}/menu-icons/{group:.+}',
            self.module_menu_icon)
        router.add_get(
            r'/analyses/{module_name:[0-9a-zA-Z]+}/{analysis_name:[0-9a-zA-Z]+}/{part:[.0-9a-zA-Z]+}',
            self.analysis_descriptor)
        router.add_get(
            r'/analyses/{module_name:[0-9a-zA-Z]+}/{analysis_name:[0-9a-zA-Z]+}',
            self.analysis_descriptor)
        router.add_post('/utils/to-pdf', self._client_only(self.pdf))
        router.add_get('/api/datasets', self._own_origin(self.datasets))  # for jmvconnect
        router.add_get('/i18n/', self.i18n_manifest)
        router.add_get(r'/i18n/{path:.+}', make_static_dir_handler(self._i18n_path))

        if ds:
            router.add_get(r'/{instance_id:[a-f0-9-]+}/{path:.*}', make_forward(ds))
            router.add_get(r'/{path:.*}', make_forward(ds))
        else:
            router.add_get(r'/assets/{path:.+}', make_static_dir_handler(ap, ch))
            router.add_get(r'/{instance_id:[a-f0-9-]+}/',
                make_single_file_handler(os.path.join(cp, 'index.html'), 'text/html', ch))
            router.add_get(r'/{path:[-0-9a-z.]*}', make_static_dir_handler(cp, ch))

    def add_analysisui_routes(self, router: web.UrlDispatcher):
        ch = self._cache_headers
        cp = self._client_path
        ap = self._assets_path
        ds = self._dev_server

        if ds:
            router.add_get('/', self.version)
            router.add_get(r'/{instance_id:[a-f0-9-]+}/{path:.*}',
                make_forward(ds, 'analysisui.html'))
            router.add_get(r'/{path:.*}', make_forward(ds))
        else:
            analysisui_path = os.path.join(cp, 'analysisui.html')
            router.add_get(r'/{instance_id:[-0-9a-f]+}/',
                make_single_file_handler(analysisui_path, 'text/html', ch))
            router.add_get(r'/assets/{path:.+}', make_static_dir_handler(ap, ch))
            router.add_get(r'/{path:[-.0-9a-zA-Z]+}', make_static_dir_handler(cp, ch))

    def add_resultsview_routes(self, router: web.UrlDispatcher):
        ch = self._cache_headers
        cp = self._client_path
        ap = self._assets_path
        ds = self._dev_server

        if ds:
            router.add_get('/', self.version)
            router.add_get(
                r'/{instance_id:[-0-9a-z]+}/{analysis_id:[0-9]+}/res/{resource_id:.+}',
                self.resource)
            router.add_get(
                r'/{instance_id:[-0-9a-z]+}/{analysis_id:[0-9]+}/module/{path:.+}',
                self.module_asset)
            router.add_get(r'/{instance_id:[a-f0-9-]+}/{analysis_id:[0-9]+}/{path:.*}',
                make_forward(ds, 'resultsview.html'))
            router.add_get(r'/{path:.*}', make_forward(ds))
        else:
            resultsview_path = os.path.join(cp, 'resultsview.html')
            router.add_get(r'/{instance_id:[-0-9a-z]+}/{analysis_id:[0-9]+}/',
                make_single_file_handler(resultsview_path, 'text/html', ch))
            router.add_get(r'/assets/{path:.+}', make_static_dir_handler(ap, ch))
            router.add_get(r'/{path:[-.0-9a-zA-Z]+}', make_static_dir_handler(cp, ch))
            router.add_get(
                r'/{instance_id:[-0-9a-z]+}/{analysis_id:[0-9]+}/res/{resource_id:.+}',
                self.resource)
            router.add_get(
                r'/{instance_id:[-0-9a-z]+}/{analysis_id:[0-9]+}/module/{path:.+}',
                self.module_asset)


# Server

class Server:

    ETRON_RESP_REGEX = re.compile(r'^response: ([a-z-]+) \(([0-9]+)\) ([10]) ?"(.*)"\n?$')
    ETRON_NOTF_REGEX = re.compile(r'^notification: ([a-z-]+) ?(.*)\n?$')

    def __init__(self, bind_host='127.0.0.1', session_id=None,
                 stdin_slave=False, debug=False, dev_server=None):

        mimetypes.add_type('text/html', '.html')
        mimetypes.add_type('application/javascript', '.js')
        mimetypes.add_type('text/css', '.css')
        mimetypes.add_type('image/svg+xml', '.svg')
        mimetypes.add_type('text/protobuf', '.proto')
        mimetypes.add_type('application/json', '.json')
        mimetypes.add_type('font/woff', '.woff')

        self._session = None
        self._session_id = session_id if session_id is not None else str(uuid.uuid4())
        self._ioloop = asyncio.get_event_loop()
        self._host = bind_host
        self._stdin_slave = stdin_slave
        self._debug = debug
        self._dev_server = dev_server
        self._roots: list = []

        self.ports_opened = self._ioloop.create_future()

        self._spool_path = conf.get('spool_path')
        if self._spool_path is None:
            self._spool = TemporaryDirectory()
            self._spool_path = os.path.realpath(self._spool.name)

        if stdin_slave:
            self._thread = threading.Thread(target=self._read_stdin)
            self._thread.daemon = True
            self._thread.start()

        self._etron_reqs: list = []
        self._etron_req_id = 0
        self._port_file = None

    def _set_update_status(self, status):
        self._request({'cmd': 'software-update', 'args': [status]})

    def _request(self, request):
        request['id'] = str(self._etron_req_id)
        self._etron_req_id += 1
        self._etron_reqs.append(request)
        sys.stdout.write(f'request: {request["cmd"]} ({request["id"]}) "{request["args"][0]}"\n')
        sys.stdout.flush()

    def _pdfify(self, html_path: str) -> asyncio.Future:
        future = self._ioloop.create_future()
        self._request({'cmd': 'convert-to-pdf', 'args': [html_path], 'waiting': future})
        return future

    def _read_stdin(self):
        try:
            for line in sys.stdin:
                asyncio.run_coroutine_threadsafe(
                    self._process_stdin(line.strip()), self._ioloop)
        except OSError:
            pass
        self._ioloop.call_soon_threadsafe(self.stop)

    async def _process_stdin(self, line):
        match = Server.ETRON_RESP_REGEX.match(line)
        if match:
            req_id = match.group(2)
            for request in self._etron_reqs:
                if request['id'] == req_id:
                    if match.group(3) == '1':
                        request['waiting'].set_result(match.group(4))
                    else:
                        request['waiting'].set_exception(RuntimeError(match.group(4)))
                    self._etron_reqs.remove(request)
                    return

        match = Server.ETRON_NOTF_REGEX.match(line)
        if match:
            if match.group(1) == 'update':
                self._session.set_update_status(match.group(2))
            return

        if line.startswith('install: ') or line.startswith('install-and-quit: '):
            if line.startswith('install: '):
                path, quit_after = line[9:], False
            else:
                path, quit_after = line[18:], True
            try:
                await self._session.restart_engines()
                await self._session.modules.install_from_file(path, update=True)
                self._session.notify_global_changes()
            except Exception:
                import traceback
                print(traceback.format_exc())
            if quit_after:
                self.stop()
        else:
            sys.stderr.write(line)
            sys.stderr.flush()

    def stop(self):
        if self._session is not None:
            self._session.stop()

    def start(self):
        create_task(self._run())

    async def wait_ended(self):
        if self._session is not None:
            await self._session.wait_ended()

    async def _run(self):
        client_path = conf.get('client_path')
        i18n_path = conf.get('i18n_path') or os.path.join(conf.get('home'), 'i18n', 'json')

        session_path = os.path.join(self._spool_path, self._session_id)
        os.makedirs(session_path)

        self._session = Session(self._spool_path, self._session_id)
        self._session.set_update_request_handler(self._set_update_status)
        await self._session.start()

        assets_path = os.path.join(client_path, 'assets')
        cache_headers: dict = (
            {'Cache-Control': 'private, no-cache, must-revalidate, max-age=0'}
            if conf.get('devel', False)
            else {'Cache-Control': 'private, max-age=60'}
        )

        host = conf.get('hostname', '127.0.0.1')
        host_a = conf.get('host_a', host)
        host_b = conf.get('host_b',
            host_a if re.match(r'[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+', host) else f'a.{host_a}')
        host_c = conf.get('host_c',
            host_a if re.match(r'[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+', host) else f'r.{host_a}')

        parsed_a = urlparse(f'//{host_a}')
        parsed_b = urlparse(f'//{host_b}')
        parsed_c = urlparse(f'//{host_c}')

        path_a = parsed_a.path.rstrip('/')
        path_b = parsed_b.path.rstrip('/')
        path_c = parsed_c.path.rstrip('/')

        port_a = parsed_a.port or 0
        port_b = parsed_b.port or 0
        port_c = parsed_c.port or 0

        host_a = parsed_a.hostname
        host_b = parsed_b.hostname
        host_c = parsed_c.hostname

        if host_a != host_b and host_b != host_c:
            separate_by = 'host'
        elif path_a != path_b and path_b != path_c:
            separate_by = 'path'
            if port_a == 0:
                port_a = 80
        elif port_a == 0 and port_b == 0 and port_c == 0:
            separate_by = 'port'
        elif port_a != port_b and port_b != port_c:
            separate_by = 'port'
        else:
            raise ValueError('cannot determine separation mode for hosts/ports')

        handlers = _Handlers(self._session, client_path, assets_path, i18n_path,
                             self._dev_server, cache_headers, self)

        main_app = web.Application(client_max_size=CLIENT_MAX_SIZE)
        handlers.add_main_routes(main_app.router)

        try:
            from .extras import get_extra_handlers
            for h_path, handler in get_extra_handlers(self._session):
                main_app.router.add_route('*', h_path, handler)
        except ImportError:
            pass

        analysisui_app = web.Application(client_max_size=CLIENT_MAX_SIZE)
        handlers.add_analysisui_routes(analysisui_app.router)

        resultsview_app = web.Application(client_max_size=CLIENT_MAX_SIZE)
        handlers.add_resultsview_routes(resultsview_app.router)

        runners: list[web.AppRunner] = []

        if separate_by == 'port':
            for app, p in ((main_app, port_a), (analysisui_app, port_b),
                           (resultsview_app, port_c)):
                r = web.AppRunner(app)
                await r.setup()
                runners.append(r)
                await _listen(r, self._host, p)
            port_a = int(runners[0].addresses[0][1])
            port_b = int(runners[1].addresses[0][1])
            port_c = int(runners[2].addresses[0][1])

        elif separate_by == 'path':
            root_app = web.Application(client_max_size=CLIENT_MAX_SIZE)
            root_app.add_subapp(path_a + '/', main_app)
            root_app.add_subapp(path_b + '/', analysisui_app)
            root_app.add_subapp(path_c + '/', resultsview_app)
            runner = web.AppRunner(root_app)
            await runner.setup()
            runners.append(runner)
            await _listen(runner, self._host, port_a)
            port_a = port_b = port_c = int(runner.addresses[0][1])

        else:  # separate_by == 'host'
            dispatch_app = web.Application(client_max_size=CLIENT_MAX_SIZE, middlewares=[
                make_host_dispatch_middleware({
                    host_a: main_app,
                    host_b: analysisui_app,
                    host_c: resultsview_app,
                })
            ])
            runner = web.AppRunner(dispatch_app)
            await runner.setup()
            runners.append(runner)
            await _listen(runner, self._host, port_a)
            port_a = port_b = port_c = int(runner.addresses[0][1])

        roots = self._roots
        if host_a is not None:
            if separate_by == 'port':
                hosts = f'{host_a}:{port_a} {host_b}:{port_b} {host_c}:{port_c}'
                roots[:] = (f'{host_a}:{port_a}', f'{host_b}:{port_b}', f'{host_c}:{port_c}')
            elif separate_by == 'path':
                if port_a != 80:
                    hosts = f'{host_a}:{port_a}'
                    roots[:] = (f'{host_a}:{port_a}{path_a}',
                                f'{host_b}:{port_b}{path_b}',
                                f'{host_c}:{port_c}{path_c}')
                else:
                    hosts = host_a
                    roots[:] = (f'{host_a}{path_a}', f'{host_b}{path_b}', f'{host_c}{path_c}')
            else:  # host
                if port_a != 80:
                    hosts = f'{host_a}:{port_a} {host_b}:{port_b} {host_c}:{port_c}'
                    roots[:] = (f'{host_a}:{port_a}', f'{host_b}:{port_b}', f'{host_c}:{port_c}')
                else:
                    hosts = f'{host_a} {host_b} {host_c}'
                    roots[:] = (host_a, host_b, host_c)

            cache_headers['Content-Security-Policy'] = (
                f"default-src 'self';"
                f" font-src 'self' data:;"
                f" img-src 'self' data:;"
                f" script-src 'self' blob: 'unsafe-inline';"
                f" style-src 'self' 'unsafe-inline';"
                f" frame-src 'self' {hosts} https://www.jamovi.org;"
                f" connect-src 'self' data:;"
            )

            log.info('listening across origin(s): %s', hosts)
            if access_key_generated:
                log.info('jamovi accessible from: %s/?access_key=%s', roots[0], access_key)

        self.ports_opened.set_result((port_a, port_b, port_c, access_key))

        app_data = Dirs.app_data_dir()
        port_name = f'{port_a}.port'
        self._port_file = os.path.join(app_data, port_name)
        with open(self._port_file, 'w', encoding='utf-8'):
            pass
        for entry in os.scandir(app_data):
            if entry.name != port_name and entry.name.endswith('.port') and entry.is_file():
                os.remove(entry.path)

        try:
            await self._session.wait_ended()
        finally:
            for runner in runners:
                await runner.cleanup()
            try:
                os.remove(self._port_file)
            except OSError:
                pass
            rmtree(session_path, ignore_errors=True)

