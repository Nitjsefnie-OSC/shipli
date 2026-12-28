/** Was der User von einem Fehler sieht. */
export function errorText(err: unknown): string {
  // eigene Meldungen sind einfache Errors ohne code; was Postgres, Kubernetes oder der Mailserver sagen, geht niemanden an
  if (err instanceof Error && err.constructor === Error && !('code' in err)) return err.message;
  console.error(err);
  return 'Das hat nicht geklappt. Versuch es nochmals oder frag den Admin.';
}
