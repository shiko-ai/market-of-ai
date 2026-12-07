import { createRequire } from "node:module";

export const adapterVersion: string = createRequire(import.meta.url)("../plugin.json").version;
