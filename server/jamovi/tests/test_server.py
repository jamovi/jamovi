
import pytest
from aiohttp import web

from jamovi.server.server import _listen


@pytest.mark.asyncio
async def test_ipv4_and_ipv6_are_given_the_same_port():
    # only one port is announced, so it has to be right for both
    runner = web.AppRunner(web.Application())
    await runner.setup()
    try:
        await _listen(runner, '', 0)
        ports = { address[1] for address in runner.addresses }
        assert len(ports) == 1
    finally:
        await runner.cleanup()
