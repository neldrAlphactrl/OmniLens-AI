const env = process.env as Record<string, string | undefined>;

export function setProcessEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete env[name];
  else env[name] = value;
}
