// Minimal TCP forwarder for the run-owned sidecar that shares the isolated Autopilot container's
// network namespace. It makes the run's canonical http://127.0.0.1:<port> URLs reachable from
// inside that container. Usage: bun forwarder.ts <listenPort>=<host>:<port> [...]
type Pair = { listen: number; host: string; port: number };

const pairs: Pair[] = Bun.argv.slice(2).map((arg) => {
  const match = /^(\d+)=([a-z0-9.-]+):(\d+)$/i.exec(arg);
  if (!match) throw new Error(`invalid mapping ${arg}`);
  return { listen: Number(match[1]), host: match[2]!, port: Number(match[3]) };
});
if (!pairs.length) throw new Error('no mappings');

// Each side owns an outbound queue so partial writes are retried on drain instead of dropped.
type Side = { socket?: Bun.Socket<Side>; peer?: Side; queue: Uint8Array[]; closing: boolean };

function send(side: Side, chunk: Uint8Array) {
  if (!side.socket || side.queue.length) { side.queue.push(chunk); return; }
  const written = side.socket.write(chunk);
  if (written < chunk.byteLength) side.queue.push(chunk.subarray(Math.max(written, 0)));
}

function flush(side: Side) {
  while (side.socket && side.queue.length) {
    const chunk = side.queue[0]!;
    const written = side.socket.write(chunk);
    if (written < chunk.byteLength) { side.queue[0] = chunk.subarray(Math.max(written, 0)); return; }
    side.queue.shift();
  }
  if (side.closing && !side.queue.length) side.socket?.end();
}

function closePeer(side: Side) {
  const peer = side.peer;
  if (!peer) return;
  peer.closing = true;
  flush(peer);
}

for (const pair of pairs) {
  Bun.listen<Side>({
    hostname: '127.0.0.1',
    port: pair.listen,
    socket: {
      open(client) {
        const down: Side = { socket: client, queue: [], closing: false };
        const up: Side = { queue: [], closing: false, peer: down };
        down.peer = up;
        client.data = down;
        Bun.connect<Side>({
          hostname: pair.host,
          port: pair.port,
          socket: {
            open(upstream) { up.socket = upstream; upstream.data = up; flush(up); },
            data(_upstream, chunk) { send(down, new Uint8Array(chunk)); },
            drain() { flush(up); },
            close() { closePeer(up); },
            error() { closePeer(up); },
            connectError() { client.end(); },
          },
        }).catch(() => client.end());
      },
      data(client, chunk) { send(client.data.peer!, new Uint8Array(chunk)); },
      drain(client) { flush(client.data); },
      close(client) { closePeer(client.data); },
      error(client) { closePeer(client.data); },
    },
  });
  console.log(`[enc-iso-fwd] 127.0.0.1:${pair.listen} -> ${pair.host}:${pair.port}`);
}
