/** ANSI-Farben für die gemeinsame Ausgabe; ohne Terminal oder mit `NO_COLOR` bleibt es bei Text. */
export const COLORS = { cyan: 36, magenta: 35, green: 32, yellow: 33, red: 31, blue: 34, gray: 90 } as const;
export type Color = keyof typeof COLORS;

export function useColor(stream: { isTTY?: boolean }, env: Record<string, string | undefined> = process.env): boolean {
  if (env["NO_COLOR"] !== undefined && env["NO_COLOR"] !== "") return false;
  if (env["FORCE_COLOR"] !== undefined && env["FORCE_COLOR"] !== "" && env["FORCE_COLOR"] !== "0") return true;
  return stream.isTTY === true;
}

export const paint = (text: string, color: Color, enabled: boolean): string => (enabled ? `\u001b[${COLORS[color]}m${text}\u001b[0m` : text);

/**
 * Zerlegt Datenströme in Zeilen und schreibt jede mit Kennzeichnung (`[server] …`). Eine unvollständige letzte Zeile
 * wartet auf ihr Ende (`flush()` schreibt sie trotzdem).
 */
export class LinePrefixer {
  private rest = "";

  constructor(
    private readonly label: string,
    private readonly color: Color,
    private readonly write: (line: string) => void,
    private readonly colored: boolean,
    private readonly width: number,
  ) {}

  private prefix(): string {
    return `${paint(`[${this.label}]`.padEnd(this.width + 2), this.color, this.colored)} `;
  }

  push(chunk: Buffer | string): void {
    const text = this.rest + chunk.toString();
    const parts = text.split(/\r?\n/);
    this.rest = parts.pop() ?? "";
    for (const line of parts) this.write(`${this.prefix()}${line}`);
  }

  flush(): void {
    if (this.rest !== "") this.write(`${this.prefix()}${this.rest}`);
    this.rest = "";
  }
}
