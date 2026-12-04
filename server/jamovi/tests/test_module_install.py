
from asyncio import CancelledError
from asyncio import sleep
from types import SimpleNamespace

import pytest

from jamovi.server.instance import Instance
from jamovi.server import jamovi_pb2 as jcoms


def _instance():
    # an instance with just what installing a module uses
    instance = Instance.__new__(Instance)
    instance._session = SimpleNamespace(modules=None)
    instance._perms = SimpleNamespace(library=SimpleNamespace(addRemove=True))
    instance._coms = None
    instance._instance_id = 'test'
    instance._module_tasks = set()
    instance._module_install_tasks = { }
    return instance


def _request(command, path='module.jmo'):
    request = jcoms.ModuleRR()
    request.command = jcoms.ModuleRR.ModuleCommand.Value(command)
    request.path = path
    return request


async def _install_slow_to_cancel(install):
    # downloads until cancelled, then takes a few turns to finish cancelling
    try:
        await sleep(10)
    except CancelledError:
        for _ in range(3):
            await sleep(0)
        raise


@pytest.mark.asyncio
async def test_an_install_started_again_while_the_last_is_cancelling_can_be_cancelled():
    instance = _instance()
    instance._install_module = _install_slow_to_cancel

    await instance._on_module(_request('INSTALL'))
    first = instance._module_install_tasks['module.jmo']['task']
    await sleep(0)

    await instance._on_module(_request('CANCEL_INSTALL'))
    await instance._on_module(_request('INSTALL'))
    second = instance._module_install_tasks['module.jmo']['task']
    assert second is not first

    # the first finishes cancelling, and mustn't forget the second
    for _ in range(10):
        await sleep(0)
    assert first.cancelled()
    assert instance._module_install_tasks['module.jmo']['task'] is second

    await instance._on_module(_request('CANCEL_INSTALL'))
    for _ in range(10):
        await sleep(0)
    assert second.cancelled()
    assert 'module.jmo' not in instance._module_install_tasks


@pytest.mark.asyncio
async def test_a_finished_install_is_forgotten():
    instance = _instance()

    async def install(install):
        return None
    instance._install_module = install

    await instance._on_module(_request('INSTALL'))
    for _ in range(3):
        await sleep(0)

    assert 'module.jmo' not in instance._module_install_tasks
