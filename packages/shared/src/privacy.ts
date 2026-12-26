/** Names of settings that hold a password or key, in server.properties and other `key=value` files. */
const SECRET_KEY = /(password|secret|token)/i;
export const isSecretKey = (key: string): boolean => SECRET_KEY.test(key);

const HIDDEN = "•••";
const V4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function isAddress(text: string): boolean {
  if (V4.test(text)) return text.split(".").every((n) => Number(n) <= 255);
  const groups = text.split(":");
  // Eight groups, or fewer with one "::"; a time such as 12:00:00 is neither.
  if (groups.length < 3 || groups.length > 9) return false;
  if (V4.test(groups.at(-1)!)) groups.splice(-1, 1, "0", "0");
  if (!groups.every((g) => /^[0-9a-f]{0,4}$/i.test(g))) return false;
  const at = text.indexOf("::");
  return at < 0 ? groups.length === 8 && groups.every(Boolean) : text.indexOf("::", at + 1) < 0;
}

/** Hides IP addresses in a log line: they are players' personal data, for people who manage players. */
export function maskAddresses(text: string): string {
  return text.replace(/[0-9a-f:.]{3,}/gi, (token) => {
    const end = /[:.]*$/.exec(token.slice(-8))![0];
    const core = end && !token.endsWith("::") ? token.slice(0, -end.length) : token;
    if (isAddress(core)) return HIDDEN + token.slice(core.length);
    const port = /^(.*):(\d{1,5})$/.exec(core);
    return port && V4.test(port[1]!) && isAddress(port[1]!) ? `${HIDDEN}:${port[2]}${token.slice(core.length)}` : token;
  });
}
