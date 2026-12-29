// Läuft einmal vor npm test (--test-global-setup), auch mit einzelnen Dateien. Ohne das scheiterten nach einem git pull
// mit neuer Spalte Dutzende Tests mit „column … does not exist“
export async function globalSetup() {
  if (!process.env.DATABASE_URL) return console.warn('DATABASE_URL is not set, tests that need Postgres are skipped (see CONTRIBUTING.md)');
  try {
    await import('./db-init.ts');
  } catch (err) {
    throw new Error('Cannot set up the test database, is Postgres from CONTRIBUTING.md running?', { cause: err });
  }
}
