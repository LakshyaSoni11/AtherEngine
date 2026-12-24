const counters = new Map<string, number>();

export function inc(name: string, labels: Record<string, string> = {}): void {
  const key = `${name}{${Object.entries(labels).map(([k, v]) => `${k}="${v}"`).join(',')}}`;
  counters.set(key, (counters.get(key) ?? 0) + 1);
}

export function renderMetrics(): string {
  const lines = ['# TYPE aether_requests_total counter'];
  for (const [key, value] of counters) lines.push(`aether_requests_total ${value} # ${key}`);
  return `${lines.join('\n')}\n`;
}
