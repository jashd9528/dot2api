import http from "node:http";
const sockets = [
  process.env.USERPROFILE + "/.codex/app-server-control/app-server-control.sock",
  process.env.USERPROFILE + "/.codex/app-server-daemon/daemon-updater.sock",
];
const body = JSON.stringify({ method: "/oaiproto.codex_app_server_backend.ThreadService/ListThreads", request: {} });
for (const socketPath of sockets) {
  await new Promise((resolve) => {
    const req = http.request(
      { socketPath, path: "/grpc", method: "POST", headers: { "content-type": "application/json", accept: "application/json", "content-length": Buffer.byteLength(body) }, timeout: 5000 },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => { console.log(socketPath.split("/").pop(), "->", res.statusCode, String(data).slice(0, 300)); resolve(); });
      },
    );
    req.on("error", (e) => { console.log(socketPath.split("/").pop(), "-> ERR", e.code ?? e.message); resolve(); });
    req.on("timeout", () => { req.destroy(new Error("timeout")); });
    req.end(body);
  });
}
