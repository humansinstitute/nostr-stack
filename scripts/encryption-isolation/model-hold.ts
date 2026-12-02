// Model hold gate for failure tests: a fixed-target TCP forwarder in front of the run's model server.
// Runs alone in a bare Bun image on the run's --internal network. The harness controls it only with
// container signals on the exact owned container: SIGUSR1 holds, SIGUSR2 releases. While held, new
// connections are not forwarded and client bytes on existing connections are queued, so no request
// reaches the model until release. Nothing is parsed, logged or hashed except per-connection
// {seq, received_at, released_at, status}.
// Usage: bun model-hold.ts <listenPort> <modelIp> <modelPort> [listenHost=0.0.0.0]
const [listenText, modelHost, modelPortText, listenHost = '0.0.0.0'] = Bun.argv.slice(2);
const listenPort = Number(listenText);
const modelPort = Number(modelPortText);
if (!Number.isInteger(listenPort) || !Number.isInteger(modelPort) || !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(modelHost ?? '') || !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(listenHost)) {
  throw new Error('usage: model-hold.ts <listenPort> <modelIp> <modelPort>');
}

type Conn = {
  seq: number;
  client: Bun.Socket<Conn>;
  upstream?: Bun.Socket<unknown>;
  toUpstream: Uint8Array[];
  toClient: Uint8Array[];
  connecting: boolean;
  closed: boolean;
  releasedAt: string | null;
};

let held = false;
let seq = 0;
const live = new Set<Conn>();
const emit = (entry: Record<string, unknown>) => console.log(JSON.stringify(entry));

function write(socket: Bun.Socket<unknown> | Bun.Socket<Conn>, queue: Uint8Array[]) {
  while (queue.length) {
    const chunk = queue[0]!;
    const written = socket.write(chunk);
    if (written < chunk.byteLength) { queue[0] = chunk.subarray(Math.max(written, 0)); return; }
    queue.shift();
  }
}

function close(conn: Conn, status: string) {
  if (conn.closed) return;
  conn.closed = true;
  live.delete(conn);
  conn.upstream?.end();
  conn.client.end();
  emit({ type: 'conn', seq: conn.seq, released_at: conn.releasedAt, status });
}

function connectUpstream(conn: Conn) {
  if (conn.upstream || conn.connecting || conn.closed) return;
  conn.connecting = true;
  Bun.connect({
    hostname: modelHost!,
    port: modelPort,
    socket: {
      open(socket) { conn.upstream = socket; conn.connecting = false; if (!held) write(socket, conn.toUpstream); },
      data(_socket, chunk) { conn.toClient.push(new Uint8Array(chunk)); write(conn.client, conn.toClient); },
      drain(socket) { if (!held) write(socket, conn.toUpstream); },
      close() { close(conn, 'upstream_closed'); },
      error() { close(conn, 'upstream_error'); },
      connectError() { close(conn, 'upstream_connect_error'); },
    },
  }).catch(() => close(conn, 'upstream_connect_error'));
}

function release() {
  held = false;
  emit({ type: 'gate', held: false, at: new Date().toISOString() });
  for (const conn of live) {
    conn.releasedAt = new Date().toISOString();
    emit({ type: 'conn', seq: conn.seq, released_at: conn.releasedAt, status: 'released' });
    if (conn.upstream) write(conn.upstream, conn.toUpstream); else connectUpstream(conn);
  }
}

process.on('SIGUSR1', () => { held = true; emit({ type: 'gate', held: true, at: new Date().toISOString() }); });
process.on('SIGUSR2', release);

Bun.listen<Conn>({
  hostname: listenHost,
  port: listenPort,
  socket: {
    open(client) {
      seq += 1;
      const conn: Conn = { seq, client, toUpstream: [], toClient: [], connecting: false, closed: false, releasedAt: null };
      client.data = conn;
      live.add(conn);
      const now = new Date().toISOString();
      emit({ type: 'conn', seq, received_at: now, ...(held ? { held_at: now } : {}), status: held ? 'held' : 'forwarded' });
      if (!held) connectUpstream(conn);
    },
    data(client, chunk) {
      const conn = client.data;
      conn.toUpstream.push(new Uint8Array(chunk));
      if (held) {
        // A keep-alive connection opened before the hold must not slip a new request through.
        if (conn.upstream) emit({ type: 'conn', seq: conn.seq, held_at: new Date().toISOString(), released_at: null, status: 'held' });
        return;
      }
      if (conn.upstream) write(conn.upstream, conn.toUpstream);
    },
    drain(client) { write(client, client.data.toClient); },
    close(client) { close(client.data, 'client_closed'); },
    error(client) { close(client.data, 'client_error'); },
  },
});
emit({ type: 'gate', held: false, at: new Date().toISOString(), listening: listenPort });
