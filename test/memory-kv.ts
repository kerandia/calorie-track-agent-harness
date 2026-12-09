import type { Kv } from "../.flue/lib/schedules.js";

/**
 * In-memory Redis slice for failure-injection tests. `now` is injectable so a
 * lease can expire without waiting. `failHset` throws that many times.
 */
export class MemoryKv implements Kv {
  readonly strings = new Map<string, { v: string; exp?: number }>();
  readonly hashes = new Map<string, Record<string, string>>();
  readonly zsets = new Map<string, Map<string, number>>();
  failHset = 0;

  constructor(private readonly now: () => number = Date.now) {}

  private live(key: string): string | undefined {
    const row = this.strings.get(key);
    if (!row) return undefined;
    if (row.exp !== undefined && this.now() >= row.exp) {
      this.strings.delete(key);
      return undefined;
    }
    return row.v;
  }

  async get(key: string): Promise<string | null> {
    return this.live(key) ?? null;
  }

  async set(key: string, value: string | number, opts?: { nx?: boolean; ex?: number }): Promise<"OK" | null> {
    if (opts?.nx && this.live(key) !== undefined) return null;
    this.strings.set(key, {
      v: String(value),
      exp: opts?.ex !== undefined ? this.now() + opts.ex * 1000 : undefined,
    });
    return "OK";
  }

  async del(...keys: string[]): Promise<number> {
    let n = 0;
    for (const key of keys) {
      if (this.strings.delete(key)) n++;
      if (this.hashes.delete(key)) n++;
      if (this.zsets.delete(key)) n++;
    }
    return n;
  }

  async incr(key: string): Promise<number> {
    const n = Number(this.live(key) ?? 0) + 1;
    this.strings.set(key, { v: String(n) });
    return n;
  }

  async decr(key: string): Promise<number> {
    const n = Number(this.live(key) ?? 0) - 1;
    this.strings.set(key, { v: String(n) });
    return n;
  }

  async hgetall<T extends Record<string, unknown>>(key: string): Promise<T | null> {
    const row = this.hashes.get(key);
    return row ? ({ ...row } as T) : null;
  }

  async hset(key: string, value: Record<string, string>): Promise<number> {
    if (this.failHset > 0) {
      this.failHset--;
      throw new Error("hset failed");
    }
    this.hashes.set(key, { ...(this.hashes.get(key) ?? {}), ...value });
    return Object.keys(value).length;
  }

  async zadd(key: string, score: { score: number; member: string }): Promise<number> {
    const z = this.zsets.get(key) ?? new Map<string, number>();
    const added = z.has(score.member) ? 0 : 1;
    z.set(score.member, score.score);
    this.zsets.set(key, z);
    return added;
  }

  async zrange(key: string, start: number, stop: number, opts?: { rev?: boolean }): Promise<string[]> {
    const z = this.zsets.get(key);
    if (!z) return [];
    const members = [...z.entries()].sort((a, b) => (opts?.rev ? b[1] - a[1] : a[1] - b[1])).map(([m]) => m);
    const end = stop < 0 ? members.length + stop : stop;
    return members.slice(start, end + 1);
  }

  async zrem(key: string, member: string): Promise<number> {
    return this.zsets.get(key)?.delete(member) ? 1 : 0;
  }

  async zcard(key: string): Promise<number> {
    return this.zsets.get(key)?.size ?? 0;
  }

  async expire(key: string, seconds: number): Promise<number> {
    const row = this.strings.get(key);
    if (!row || this.live(key) === undefined) return 0;
    row.exp = this.now() + seconds * 1000;
    return 1;
  }

  async eval(_script: string, keys: string[], args: (string | number)[]): Promise<number> {
    if (this.live(keys[0]!) === String(args[0])) {
      this.strings.delete(keys[0]!);
      return 1;
    }
    return 0;
  }

  async scan(cursor: string | number, opts: { match: string; count: number }): Promise<[string, string[]]> {
    if (String(cursor) !== "0") return ["0", []];
    const prefix = opts.match.replace(/\*.*$/, "");
    const keys = new Set<string>([...this.strings.keys(), ...this.hashes.keys(), ...this.zsets.keys()]);
    return ["0", [...keys].filter((key) => key.startsWith(prefix))];
  }
}
