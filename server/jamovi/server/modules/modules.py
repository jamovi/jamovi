
import os
import os.path
import logging
import shutil
import json
from zipfile import ZipFile
from asyncio import Lock
from asyncio import shield
from collections import namedtuple
from typing import Callable
from functools import lru_cache

import yaml

from jamovi.core import Dirs
from jamovi.core import PlatformInfo

import jamovi.server.i18n as i18n
from jamovi.server.utils import conf
from jamovi.server.downloader import Downloader
from jamovi.server.downloader import DownloadError
from jamovi.server.utils.stream import ProgressStream
from jamovi.server.utils.stream import progress_stream
from jamovi.server.utils.zipverify import verify_jmo
from jamovi.server.appinfo import determine_r_version
from jamovi.server.appinfo import app_info

try:
    from yaml import CSafeLoader as Loader
except ImportError:
    from yaml import SafeLoader as Loader


log = logging.getLogger('jamovi')


LibraryContent = namedtuple('Library', 'message modules')


class LibraryError(Exception):
    pass


class DataSetMeta:
    def __init__(self):
        self.name = ''
        self.title = ''
        self.description = ''
        self.path = ''
        self.tags: list = []


class License:
    def __init__(self):
        self.name = ''
        self.url = ''


class ModuleMeta:
    def __init__(self):
        self.name = ''
        self.title = ''
        self.build_time = 0
        self.version = [0, 0, 0]
        self.description = ''
        self.authors: list = []
        self.analyses: list = []
        self.datasets: list = []
        self.menu_icons: dict[str, str] = {}
        self.path = ''
        self.is_sys = False
        self.new = False
        self.min_app_version = [0, 0, 0, 0]
        self.license: License | None = None
        self.datasets_license: License | None = None
        self.visible = True
        self.incompatible = False
        self.i18n_msgs: dict | None = None
        self.category = ''
        self._code: str | None = None
        self.index = 1

    def get(self, name):
        for analysis in self.analyses:
            if analysis.name == name:
                return analysis
        else:
            return None

    def __getitem__(self, name):
        for analysis in self.analyses:
            if analysis.name == name:
                return analysis
        else:
            raise KeyError

    @property
    def language(self):
        return self._code

    def set_language(self, code):
        if code != self._code:
            self.i18n_msgs = None
            self._code = code

    def load_translations(self, code):
        self.set_language(code)
        self.i18n_msgs = self._load_translations(code)
        return bool(self.i18n_msgs)

    @lru_cache(None)
    def _load_translations(self, code):
        if code:
            i18n_root = os.path.join(self.path, 'R', self.name, 'i18n', f'{code}.json')
            if os.path.exists(i18n_root):
                with open(i18n_root, 'r', encoding='utf-8') as stream:
                    i18n_def = json.load(stream)
                    return i18n_def['locale_data']['messages']

        return { }

    def translate(self, value):
        if value == '':
            return value

        if self.i18n_msgs is None and self._code:
            self.i18n_msgs = self._load_translations(self._code)

        translation = value

        if self.i18n_msgs:
            trans = self.i18n_msgs.get(value)
            if trans is not None:
                translation = trans[0].strip()
                if translation == '':
                    translation = value

        return translation


class AnalysisMeta:
    def __init__(self):
        self.name = ''
        self.ns = ''
        self.title = ''
        self.ribbon = ''
        self.menuGroup = ''
        self.menuSubgroup = ''
        self.menuTitle = ''
        self.menuSubtitle = ''
        self.addon_for: list | None = None
        # the versions of its parent's interface an addon supports, None for
        # any
        self.addon_versions: tuple | None = None
        # the version of the analysis' options and results names, as addons
        # see them
        self.interface_version = 1
        self.addons: list = []
        # the addons which aren't run, as they don't support the analysis'
        # interface version: (ns, name, versions)
        self.skipped_addons: list = []
        self.in_menu = True
        self.defn: dict = {}
        self.translated = ''
        self.category = ''

    def translate_defaults(self, module_meta, code):
        if self.translated == code:
            return

        if not module_meta.load_translations(code):
            return

        options_defn = self.defn['options']
        for opt_defn in options_defn:
            if 'name' not in opt_defn or 'type' not in opt_defn:
                continue
            self.tag_translatable_defaults(module_meta, opt_defn)
        self.translated = code

    def tag_translatable_defaults(self, module_meta, opt_defn, _default_value=None):
        if _default_value is None:
            if 'default' in opt_defn and opt_defn['default'] is not None:
                translated = self.tag_translatable_defaults(module_meta, opt_defn, opt_defn['default'])
                if translated is not None:
                    opt_defn['default'] = translated
                return None
        else:
            typ  = opt_defn['type']
            if typ == 'String':
                return  module_meta.translate(_default_value)
            elif typ == 'Group':
                for element in opt_defn['elements']:
                    translated = self.tag_translatable_defaults(module_meta, element, _default_value[element['name']])
                    if translated is not None:
                        _default_value[element['name']] = translated
            elif typ == 'Array':
                for i, value in enumerate(_default_value):
                    translated = self.tag_translatable_defaults(module_meta, opt_defn['template'], value)
                    if translated is not None:
                        _default_value[i] = translated

        return _default_value


LIBRARY_ROOT = f'https://library.jamovi.org/{app_info.os}/R{app_info.r_version}'


class Modules:

    def __init__(self, settings):
        self._settings = settings
        self._read = False
        self._modules = [ ]
        self._listeners = [ ]
        self._original: list | None = None
        self._read_task = None
        self._install_lock = Lock()

    def get(self, name):
        for module in self._modules:
            if module.name == name:
                return module
        raise KeyError()

    def __getitem__(self, name):
        for module in self._modules:
            if module.name == name:
                return module
        raise KeyError()

    def __contains__(self, name):
        for module in self._modules:
            if module.name == name:
                return True
        return False

    def add_listener(self, listener):
        self._listeners.append(listener)

    def remove_listener(self, listener):
        self._listeners.remove(listener)

    def _notify_listeners(self, event):
        # the modules have already changed by now, so a listener which fails
        # doesn't keep the others from being told, or fail the install
        for listener in self._listeners:
            try:
                listener(event)
            except Exception as e:
                log.exception(e)

    async def read(self):
        if self._read is False:
            await self._reread_installed()
            self._original = list(map(lambda x: x.name, self._modules))

    def read_library(self) -> ProgressStream:

        if self._read_task is not None:
            self._read_task.cancel()

        self._read_task = self._read_library()
        return self._read_task

    @progress_stream
    async def _read_library(self, progress):
        lang_code = i18n.get_language()
        if lang_code and not lang_code.startswith('en'):
            lang_stream = Downloader.download(
                f'{LIBRARY_ROOT}/index-{lang_code}')
            try:
                result = await lang_stream
                return self._parse_index(result)
            except DownloadError as e:
                if e.status != 404:
                    raise

        url = f'{LIBRARY_ROOT}/index'
        result = await Downloader.download(url)
        return self._parse_index(result)

    def _parse_index(self, path):
        try:
            message = None
            modules = [ ]
            module_data = yaml.load(path, Loader=Loader)
            if 'jds' not in module_data:
                raise LibraryError('No jds')
            jds = float(module_data['jds'])
            if jds > 1.4:
                raise ValueError('The library requires a newer version of jamovi. Please upgrade to the latest version of jamovi.')
            message = module_data.get('message')
            for defn in module_data['modules']:
                module = self._parse_module_defn(defn)
                modules.append(module)

            content = LibraryContent(message, modules)
            return content
        except Exception as e:
            log.exception(e)
            raise ValueError('Unable to parse module list. Please try again later.') from e

    def _read_module(self, path, is_sys=False):
        defn = None
        for leaf in ('jamovi-full.yaml', 'jamovi.yaml'):
            try:
                meta_path = os.path.join(path, leaf)
                with open(meta_path, encoding='utf-8') as stream:
                    defn = yaml.load(stream, Loader=Loader)
            except FileNotFoundError:
                continue
            else:
                break

        return self._parse_module_defn(defn, path, is_sys)


    def _read_modules(self, pth, is_system):

        modules = [ ]

        for entry in os.scandir(pth):
            if entry.name == 'base':
                continue
            if entry.is_dir() is False:
                continue
            try:
                module = self._read_module(entry.path, is_system)
                if not is_system:
                    module.new = self._read and module.name not in (self._original or [])
                modules.append(module)
            except Exception as e:
                log.exception(e)

        modules = list(sorted(modules, key=lambda m: m.index))

        return modules


    def _attach_addons(self):
        # fill in addons. a module installed twice (in the system's modules
        # and the user's) is the first one read, as get() has it; the other
        # neither adds addons (an analysis would have each addon twice) nor
        # has them
        modules_by_name = { }
        for module in self:
            modules_by_name.setdefault(module.name, module)
        modules = list(modules_by_name.values())

        for module in self:
            for analysis in module.analyses:
                del analysis.addons[:]
                del analysis.skipped_addons[:]

        for module in modules:
            for analysis in module.analyses:
                if analysis.addon_for is not None:
                    try:
                        (ns, name) = analysis.addon_for
                        target_module = modules_by_name.get(ns)
                        target_analysis = next(iter(filter(lambda a: a.name == name, target_module.analyses)))
                        # an addon which doesn't support the version of
                        # the analysis installed isn't run, but the analysis
                        # says so (see Analysis.skipped_addons)
                        versions = analysis.addon_versions
                        if versions is not None and target_analysis.interface_version not in versions:
                            target_analysis.skipped_addons.append((analysis.ns, analysis.name, versions))
                        else:
                            target_analysis.addons.append((analysis.ns, analysis.name))
                    except Exception:
                        pass

        for module in self:
            for analysis in module.analyses:
                analysis.addons.sort()
                analysis.skipped_addons.sort()

        self._notify_listeners({ 'type': 'addonsChanged' })


    async def _reread_installed(self):

        module_path = conf.get('modules_path')
        user_module_path = None

        if os.name != 'nt':
            module_paths = module_path.split(':')
        else:
            module_paths = module_path.split(';')

        user_module_path = os.path.join(Dirs.app_data_dir(), 'modules')
        os.makedirs(user_module_path, exist_ok=True)


        modules = [ ]

        try:
            for pth in module_paths:
                try:
                    modules_here = self._read_modules(pth, is_system=True)
                    modules += modules_here
                except Exception as e:
                    log.exception(e)

            try:
                modules_here = self._read_modules(user_module_path, is_system=False)
                modules += modules_here
            except Exception as e:
                log.exception(e)

            self._read = True
        except Exception as e:
            log.exception(e)

        self._modules = modules
        self._attach_addons()

    def set_visibility(self, name, value):
        for module in self._modules:
            if module.name == name:
                module.visible = value
                return True
        return False

    async def uninstall(self, name):
        module_dir = os.path.join(Dirs.app_data_dir(), 'modules', name)
        shutil.rmtree(module_dir)
        await self._reread_installed()
        self._notify_listeners({ 'type': 'modulesChanged' })

    async def install_from_file(self, path, update: bool = False):

        # installs are serialised, so that concurrent installs can't
        # interleave their extraction and rereading of the module list
        async with self._install_lock:

            with ZipFile(path) as zip_file:

                module_dir = os.path.join(Dirs.app_data_dir(), 'modules')
                module_name = zip_file.namelist()[0].split('/')[0]
                module_path = os.path.join(module_dir, module_name)

                shutil.rmtree(module_path, ignore_errors=True)
                zip_file.extractall(module_dir)

            meta = self._read_module(module_path)

            await self._reread_installed()

        if update:
            self._notify_listeners({ 'type': 'moduleUpdated', 'data': { 'name': meta.name }})
        self._notify_listeners({ 'type': 'modulesChanged' })

    @progress_stream
    async def install(self, progress, path: str, on_extract: Callable[[], None] | None = None):
        if path.startswith(LIBRARY_ROOT):
            in_stream = Downloader.download(path)
            try:
                async for p in in_stream:
                    progress(p)
                path = await in_stream
            finally:
                in_stream.cancel()  # does nothing if it's done
            verify_jmo(path)

        # an install can only be cancelled while it is downloading; once
        # extraction begins it runs to completion, so it's shielded from
        # cancellation, and the caller is told so it can refuse to cancel
        if on_extract is not None:
            on_extract()
        await shield(self.install_from_file(path))
        return (1, 1)

    def __iter__(self):
        return self._modules.__iter__()

    def _parse_module_defn(self, defn, path='', is_sys=False):
        module = ModuleMeta()
        module.path = path
        module.is_sys = is_sys
        module.name = str(defn['name'])
        module.title = str(defn['title'])
        module.build_time = defn.get('build-time', '')
        if 'description' in defn:
            module.description = str(defn['description'])
        else:
            module.description = ''

        if 'index' in defn:
            module.index = defn['index']

        if path != '':
            module.path = path
        else:
            for arch in defn.get('architectures', [ ]):
                if arch['name'] == '*' or arch['name'] in PlatformInfo.platform():
                    module.path = f'{LIBRARY_ROOT}/{arch["path"]}'
                    break
            else:
                module.path = ''

        version = defn['version'].split('.')
        version = version[:4]
        version = list(map(int, version))
        module.version = version

        if 'category' in defn:
            module.category = str(defn['category'])
        else:
            module.category = ''

        mod_r_v = defn.get('rVersion', None)
        mod_r_v = determine_r_version(mod_r_v)

        incompatible = False
        if mod_r_v != app_info.r_version:
            incompatible = True

        if 'analyses' in defn and len(defn['analyses']) > 0:
            # we don't need to mark data-sets-only modules as
            # incompatible
            module.incompatible = incompatible

        if 'requires' in defn and 'jamovi' in defn['requires']:
            min_app_version = defn['requires']['jamovi'].lstrip('>=').strip().split('.')
            min_app_version = list(map(int, min_app_version))
        else:
            min_app_version = [0, 0, 0, 0]

        module.min_app_version = min_app_version

        module.authors = [ ]
        if 'authors' in defn:
            module.authors.extend(defn['authors'])

        if module.incompatible:
            return module

        if 'analyses' in defn:
            for analysis_defn in defn['analyses']:
                analysis = AnalysisMeta()
                analysis.name = analysis_defn['name']
                analysis.ns = analysis_defn['ns']
                analysis.title = analysis_defn['title']
                analysis.defn = analysis_defn

                analysis.menuGroup = analysis_defn['menuGroup']
                analysis.menuTitle = analysis_defn['menuTitle']
                analysis.category = analysis_defn.get('category', 'analyses')

                if 'menuSubgroup' in analysis_defn and analysis_defn['menuSubgroup'] is not None:
                    analysis.menuSubgroup = analysis_defn['menuSubgroup']
                if 'menuSubtitle' in analysis_defn and analysis_defn['menuSubtitle'] is not None:
                    analysis.menuSubtitle = analysis_defn['menuSubtitle']
                if 'interfaceVersion' in analysis_defn:
                    analysis.interface_version = int(analysis_defn['interfaceVersion'])
                if 'addonFor' in analysis_defn:
                    analysis.in_menu = False
                    addon_for = analysis_defn['addonFor']
                    if isinstance(addon_for, dict):
                        if 'versions' in addon_for:
                            analysis.addon_versions = tuple(map(int, addon_for['versions']))
                        addon_for = addon_for['analysis']
                    analysis.addon_for = addon_for.split('::')
                if 'hidden' in analysis_defn and analysis_defn['hidden'] is True:
                    analysis.in_menu = False

                module.analyses.append(analysis)

        menu_icons = defn.get('menuIcons')
        if isinstance(menu_icons, dict):
            for group, icon_path in menu_icons.items():
                if isinstance(icon_path, str):
                    module.menu_icons[str(group)] = icon_path

        if 'datasets' in defn:
            for dataset_defn in defn['datasets']:
                dataset = DataSetMeta()
                dataset.name = dataset_defn['name']
                dataset.path = dataset_defn['path']
                dataset.description = dataset_defn['description']
                if 'tags' in dataset_defn:
                    dataset.tags[:] = dataset_defn['tags']
                module.datasets.append(dataset)

        if 'license' in defn:
            license_info = defn['license']
            if 'name' in license_info:
                module.license = License()
                module.license.name = license_info['name']
                module.license.url = license_info['url']
            else:
                if 'main' in license_info:
                    module.license = License()
                    module.license.name = license_info['main']['name']
                    module.license.url  = license_info['main']['url']
                    module.datasets_license = License()
                    module.datasets_license.name = license_info['main']['name']
                    module.datasets_license.url  = license_info['main']['url']
                if 'datasets' in license_info:
                    module.datasets_license = License()
                    module.datasets_license.name = license_info['datasets']['name']
                    module.datasets_license.url  = license_info['datasets']['url']

        return module
