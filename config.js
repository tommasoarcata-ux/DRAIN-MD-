import path from "node:path";

const ownerNumber = (process.env.OWNER_NUMBER ?? "").replace(/\D/g, "");

export const config = {
  prefix: process.env.BOT_PREFIX || ".",
  ownerNumber,
  botName: process.env.BOT_NAME || "DRAIN BOT",
  warnLimit: Number.parseInt(process.env.WARN_LIMIT || "3", 10),
  dataDir: path.resolve(process.env.DATA_DIR || "./data")
};

if (!Number.isInteger(config.warnLimit) || config.warnLimit < 1) {
  throw new Error("WARN_LIMIT deve essere un numero intero maggiore di zero.");
}
