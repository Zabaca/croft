// A port whose packets are dropped, as a catalog behind a VPN that is off or a firewall looks: no answer to the
// connect at all, which is not the same as a server that accepts and says nothing. A routable address that drops is
// not something every machine has, so this is a listener that never accepts and whose queue is full. Python, because
// Bun ignores the listen backlog.
import { connect, type Socket } from "node:net";

const LISTEN = "import socket,sys\ns=socket.socket();s.bind(('127.0.0.1',0));s.listen(0);print(s.getsockname()[1],flush=True);sys.stdin.read()";

export interface DroppingPort { port: number; stop(): void }

export async function droppingPort(): Promise<DroppingPort> {
  const listener = Bun.spawn(["python3", "-c", LISTEN], { stdin: "pipe", stdout: "pipe" });
  const port = Number(new TextDecoder().decode((await listener.stdout.getReader().read()).value));
  const queued: Socket[] = [];
  const stop = () => {
    for (const s of queued) s.destroy();
    listener.kill("SIGKILL");
  };
  // Connections are made until one gets no answer: the queue is full (1 place on Linux, the system's limit on macOS).
  for (let i = 0; i < 1000; i++) {
    const socket = connect(port, "127.0.0.1");
    queued.push(socket);
    const answered = await new Promise<boolean>((done, failed) => {
      const timer = setTimeout(() => done(false), 1500);
      socket.once("connect", () => { clearTimeout(timer); done(true); });
      socket.once("error", (e) => { clearTimeout(timer); failed(e); });
    });
    if (!answered) {
      socket.destroy();
      return { port, stop };
    }
  }
  stop();
  throw new Error("the listener's queue never filled: this system does not drop what it has no room for");
}
