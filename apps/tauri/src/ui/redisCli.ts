/**
 * The Redis CLI console's pure logic (#2089) — ports of Flutter's
 * `redis_cli_workspace.dart` command list, line tokenizer, dangerous-command
 * check, and the Tab completion matchers. The component wires these to
 * the DOM; the confirm dialog itself is the shared #2104 store.
 */

/** Known Redis commands for auto-completion (Flutter `kRedisCommands`). */
export const REDIS_COMMANDS: readonly string[] = [
  "APPEND", "AUTH", "BGREWRITEAOF", "BGSAVE", "BITCOUNT", "BITFIELD", "BITOP", "BITPOS",
  "BLMOVE", "BLPOP", "BRPOP", "BZPOPMIN", "BZPOPMAX",
  "CLIENT", "COMMAND", "CONFIG", "DBSIZE", "DECR", "DECRBY", "DEL", "DISCARD", "DUMP",
  "ECHO", "EVAL", "EVALSHA", "EXEC", "EXISTS", "EXPIRE", "EXPIREAT",
  "FLUSHALL", "FLUSHDB", "FUNCTION",
  "GET", "GETBIT", "GETDEL", "GETRANGE", "GETSET",
  "HDEL", "HEXISTS", "HGET", "HGETALL", "HINCRBY", "HINCRBYFLOAT", "HKEYS", "HLEN",
  "HMGET", "HMSET", "HRANDFIELD", "HSCAN", "HSET", "HSETNX", "HSTRLEN", "HVALS",
  "INCR", "INCRBY", "INCRBYFLOAT", "INFO",
  "KEYS", "LASTSAVE", "LINDEX", "LINSERT", "LLEN", "LMOVE", "LPOP", "LPOS", "LPUSH",
  "LPUSHX", "LRANGE", "LREM", "LSET", "LTRIM",
  "MEMORY", "MGET", "MONITOR", "MSET", "MSETNX", "MULTI",
  "OBJECT", "PERSIST", "PEXPIRE", "PEXPIREAT", "PFADD", "PFCOUNT", "PFMERGE",
  "PING", "PSETEX", "PSUBSCRIBE", "PTTL", "PUBLISH", "PUBSUB", "PUNSUBSCRIBE",
  "QUIT", "RANDOMKEY", "READONLY", "READWRITE", "RENAME", "RENAMENX", "RESTORE", "ROLE",
  "RPOP", "RPOPLPUSH", "RPUSH", "RPUSHX",
  "SADD", "SAVE", "SCAN", "SCARD", "SCRIPT", "SDIFF", "SDIFFSTORE", "SELECT",
  "SET", "SETBIT", "SETEX", "SETNX", "SETRANGE", "SHUTDOWN", "SINTER", "SINTERCARD",
  "SINTERSTORE", "SISMEMBER", "SLOWLOG", "SMEMBERS", "SMISMEMBER", "SMOVE", "SPOP",
  "SRANDMEMBER", "SREM", "SSCAN", "STRLEN", "SUBSCRIBE", "SUNION", "SUNIONSTORE",
  "TIME", "TOUCH", "TTL", "TYPE", "UNSUBSCRIBE", "UNWATCH", "WAIT", "WATCH",
  "XACK", "XADD", "XAUTOCLAIM", "XCLAIM", "XDEL", "XGROUP", "XINFO", "XLEN",
  "XPENDING", "XRANGE", "XREAD", "XREADGROUP", "XREVRANGE", "XTRIM",
  "ZADD", "ZCARD", "ZCOUNT", "ZDIFF", "ZINCRBY", "ZINTER", "ZLEXCOUNT", "ZMSCORE",
  "ZPOPMAX", "ZPOPMIN", "ZRANDMEMBER", "ZRANGE", "ZRANGEBYLEX", "ZRANGEBYSCORE",
  "ZRANK", "ZREM", "ZREMRANGEBYLEX", "ZREMRANGEBYRANK", "ZREMRANGEBYSCORE",
  "ZREVRANGE", "ZREVRANGEBYLEX", "ZREVRANGEBYSCORE", "ZREVRANK", "ZSCAN", "ZSCORE",
];

/** The suggestion strip's cap (Flutter `_suggestions = matches.take(15)`). */
export const SUGGESTION_CAP = 15;

/** History's persisted cap (Flutter `_saveHistory` keeps the last 200). */
export const HISTORY_CAP = 200;

/** Splits a command line into arguments while respecting quotes and
 * escapes (Flutter `parseRedisCliCommand` parity). One differential the
 * port fixes (review round): an explicitly quoted empty token survives —
 * `SET a ""` yields the empty argument instead of dropping it, because
 * a whitespace gap with an empty buffer cannot otherwise tell `""` from
 * a plain space run. */
export function parseCliCommand(input: string): string[] {
  const args: string[] = [];
  let buffer = "";
  let inDoubleQuote = false;
  let inSingleQuote = false;
  let escaped = false;
  let sawQuote = false;

  for (const char of input) {
    if (escaped) {
      buffer += char;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      sawQuote = true;
      continue;
    }
    if (char === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      sawQuote = true;
      continue;
    }
    if (char.trim() === "" && !inDoubleQuote && !inSingleQuote) {
      if (buffer !== "") {
        args.push(buffer);
        buffer = "";
      } else if (sawQuote) {
        // The quoted-empty region ended at whitespace: `""` is an arg.
        args.push("");
      }
      sawQuote = false;
      continue;
    }
    buffer += char;
    sawQuote = false;
  }
  if (buffer !== "") args.push(buffer);
  else if (sawQuote) args.push("");
  return args;
}

/** A dangerous command's confirm-dialog copy (#2104 ConfirmRequest shape). */
export type CliDangerousCommand = {
  title: string;
  message: string;
};

/** Inspects the parsed args for destructive or dangerous operations
 * (Flutter `checkDangerousRedisCommand` parity — FLUSHALL/FLUSHDB/
 * SHUTDOWN are the dialog's CRITICAL risk level, the blocking KEYS a
 * plain detection). */
export function checkCliDangerousCommand(
  args: readonly string[],
  currentDb: number,
): CliDangerousCommand | null {
  if (args.length === 0) return null;
  const cmd = args[0]!.toUpperCase();

  if (cmd === "FLUSHALL") {
    return {
      title: "Critical Destructive Operation",
      message: "FLUSHALL will delete every key across all databases!",
    };
  }
  if (cmd === "FLUSHDB") {
    return {
      title: "Critical Destructive Operation",
      message: `FLUSHDB will delete all keys in the current database (db${currentDb})!`,
    };
  }
  if (cmd === "SHUTDOWN") {
    return {
      title: "Critical Destructive Operation",
      message: "SHUTDOWN will terminate the Redis server process!",
    };
  }
  if (cmd === "KEYS") {
    const pattern = args.length > 1 ? args[1]! : "*";
    if (pattern.includes("*") || pattern.includes("?")) {
      return {
        title: "Destructive Operation Detected",
        message: `Running "KEYS ${pattern}" can block Redis on large databases. Use SCAN instead.`,
      };
    }
  }
  return null;
}

/** The command names starting with `token` (Flutter `_handleTabCompletion`'
 * first-token matcher, case-insensitive via the uppercase compare). */
export function completeCommandPrefix(token: string): string[] {
  const prefix = token.toUpperCase();
  return REDIS_COMMANDS.filter((cmd) => cmd.startsWith(prefix));
}

/** The scanned key names starting with `token`, capped for the strip
 * (the issue's key-name autocomplete). */
export function completeKeyPrefix(
  token: string,
  keys: readonly string[],
  cap = SUGGESTION_CAP,
): string[] {
  const prefix = token.toLowerCase();
  return keys
    .filter((key) => key.toLowerCase().startsWith(prefix))
    .slice(0, cap);
}