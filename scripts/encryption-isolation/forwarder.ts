// Minimal fixed-target TCP forwarder, used twice per run:
// - the egress broker (own network namespace, on the run's --internal and egress networks), which is
//   the Autopilot's only path out and forwards only the run's own Tower/S3/relay ports;
// - the loopback sidecar sharing the Autopilot namespace, which keeps the canonical
//   http://127.0.0.1:<port> URLs working by relaying them to the broker.
// Targets come only from argv (trusted harness configuration). There is no CONNECT, no protocol
// parsing and no caller-chosen destination. Usage: bun forwarder.ts [bind:]listen=host:port [...]
// The rule grammar mirrors parseForwardRule in lib.ts (this file runs alone inside a bare Bun image).
type Pair = { bind: string; listen: number; host: string; port: number };

const pairs: Pair[] = Bun.argv.slice(2).map((arg) => {
  const match = /^(?:((?:\d{1,3}\.){3}\d{1,3}):)?(\d{1,5})=([a-z0-9][a-z0-9.-]*):(\d{1,5})$/i.exec(arg);
  if (!match) throw new Error(`invalid mapping ${arg}`);
  return { bind: match[1] ?? '127.0.0.1', listen: Number(match[2]), host: match[3]!, port: Number(match[4]) };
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
    hostname: pair.bind,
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
  console.log(`[enc-iso-fwd] ${pair.bind}:${pair.listen} -> ${pair.host}:${pair.port}`);
}
