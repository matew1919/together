"""Per-launch loopback connector for the Together Tuna CLI on macOS."""
import asyncio
import http.client
import ipaddress
import json
import re
import secrets
import socket
import ssl
import sys
import time

# Darwin netinet/in.h. The system Python on some Macs omits the symbol.
IP_BOUND_IF = getattr(socket, 'IP_BOUND_IF', 25)
API = 'api.tuna.am'


def dial(host, index):
    # Resolve first and connect to the checked numeric address on enN only.
    error = OSError('No public IPv4 address')
    for _, _, _, _, address in socket.getaddrinfo(host, 443, socket.AF_INET, socket.SOCK_STREAM):
        if not ipaddress.ip_address(address[0]).is_global:
            continue
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            sock.settimeout(6)
            sock.setsockopt(socket.IPPROTO_IP, IP_BOUND_IF, index)
            sock.connect(address)
            return sock
        except OSError as exc:
            sock.close()
            error = exc
    raise error


def service_ips(index):
    # Some CLI releases request the node by IP. Only accept addresses published
    # by Tuna itself. Never grant a generic IP bypass, even to a local process.
    with dial(API, index) as raw:
        with ssl.create_default_context().wrap_socket(raw, server_hostname=API) as tls:
            tls.sendall(b'GET /v1/system/ips HTTP/1.1\r\nHost: api.tuna.am\r\nConnection: close\r\n\r\n')
            with http.client.HTTPResponse(tls) as response:
                response.begin()
                if response.status != 200:
                    raise OSError('Tuna node list unavailable')
                data = json.loads(response.read(65536))
                nodes = {item['ip'] for item in data['nodes']}
                return nodes | {ip for cell in data['ingress_cells'] for ip in cell['ips']}


async def field(reader):
    size = (await reader.readexactly(1))[0]
    return await reader.readexactly(size)


async def destination(reader, writer, password):
    if await reader.readexactly(1) != b'\x05' or 2 not in await field(reader):
        writer.write(b'\x05\xff')
        return
    writer.write(b'\x05\x02')
    if (await reader.readexactly(1) != b'\x01' or await field(reader) != b'together'
            or not secrets.compare_digest(await field(reader), password)):
        writer.write(b'\x01\x01')
        return
    writer.write(b'\x01\x00')
    if await reader.readexactly(3) != b'\x05\x01\x00':
        return
    kind = await reader.readexactly(1)
    if kind == b'\x03':
        host = (await field(reader)).decode('ascii').lower().rstrip('.')
    elif kind == b'\x01':
        host = socket.inet_ntoa(await reader.readexactly(4))
    else:
        return
    if await reader.readexactly(2) != b'\x01\xbb':  # 443
        return
    return host


async def pump(reader, writer):
    while True:
        data = await reader.read(65536)
        if not data:
            writer.write_eof()
            return
        writer.write(data)
        await writer.drain()


async def run(interface):
    index = socket.if_nametoindex(interface)
    password = secrets.token_hex(24).encode()
    addresses, expires = set(), 0
    lock = asyncio.Lock()
    logged = set()

    async def allowed(host):
        nonlocal addresses, expires
        if host in (API, 'my.tuna.am', 'a.2na.am') or re.fullmatch(r'node-[a-z0-9-]+\.2na\.am', host):
            return True
        if not re.fullmatch(r'[0-9.]+', host):
            return False
        async with lock:
            if time.monotonic() >= expires:
                addresses = await asyncio.to_thread(service_ips, index)
                expires = time.monotonic() + 300
        return host in addresses

    async def connect(reader, writer):
        upstream = None
        tasks = []
        try:
            target = await asyncio.wait_for(destination(reader, writer, password), 5)
            if not target:
                return
            if not await allowed(target):
                writer.write(b'\x05\x02\x00\x01' + bytes(6))
                return
            sock = await asyncio.to_thread(dial, target, index)
            sock.setblocking(False)
            remote, upstream = await asyncio.open_connection(sock=sock)
            if target not in logged:
                print('Tuna напрямую через ' + interface + ' → ' + target, file=sys.stderr, flush=True)
                logged.add(target)
            writer.write(b'\x05\x00\x00\x01' + bytes(6))
            tasks = [asyncio.create_task(pump(reader, upstream)), asyncio.create_task(pump(remote, writer))]
            await asyncio.gather(*tasks)
        except (OSError, EOFError, ValueError, KeyError, asyncio.TimeoutError, http.client.HTTPException):
            if upstream is None and not writer.is_closing():
                writer.write(b'\x05\x01\x00\x01' + bytes(6))
        finally:
            for task in tasks:
                task.cancel()
            if upstream:
                upstream.close()
            writer.close()

    async with await asyncio.start_server(connect, '127.0.0.1', 0) as server:
        done = asyncio.Event()
        loop = asyncio.get_running_loop()
        # Node keeps an empty pipe open. EOF also stops us if Node crashes.
        loop.add_reader(0, done.set)
        port = server.sockets[0].getsockname()[1]
        print(f'socks5://together:{password.decode()}@127.0.0.1:{port}', flush=True)
        await done.wait()
        loop.remove_reader(0)


if __name__ == '__main__':
    if sys.platform != 'darwin' or sys.version_info < (3, 9) or not re.fullmatch(r'en[0-9]+', sys.argv[1]):
        sys.exit(1)
    try:
        asyncio.run(run(sys.argv[1]))
    except (OSError, KeyboardInterrupt):
        sys.exit(1)
