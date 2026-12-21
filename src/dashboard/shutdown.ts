import { createConnection } from "node:net";
import { controlPath } from "./local-runtime.js";

const socket = createConnection(controlPath, () => socket.write("shutdown"));
socket.setTimeout(300_000, () => socket.destroy(new Error("Shutdown timed out")));
let response = "";
socket.on("data", (data) => {
  response += data.toString();
});
socket.on("end", () => {
  if (response === "stopped")
    console.log("Cerberus and its local model stopped. Evidence retained.");
  else {
    console.error("Shutdown was not confirmed.");
    process.exitCode = 1;
  }
});
socket.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT" || error.code === "ECONNREFUSED") {
    console.log("No managed Cerberus instance running for this workspace and port.");
  } else {
    console.error(error.message);
    process.exitCode = 1;
  }
});
