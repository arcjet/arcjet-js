// Temporary: append test starts and finishes to the log as they happen.
import { appendFileSync } from "node:fs";
export default async function* (source) {
  for await (const { type, data } of source) {
    if (["test:dequeue", "test:pass", "test:fail"].includes(type)) {
      appendFileSync(process.env.HANG_LOG, `${new Date().toISOString()} ${type} ${data.nesting} ${data.file?.split("/").pop()} ${data.name}${type === "test:fail" ? " " + String(data.details?.error?.cause ?? data.details?.error) : ""}\n`);
    }
  }
}
