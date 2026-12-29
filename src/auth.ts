import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { promisify } from 'node:util';
import type { TransactionSql } from 'postgres';
import { sql } from './db.ts';
import { validateName } from './deploy.ts';
import type { Lang } from './i18n.ts';
import { validateLimits, type Limits } from './limits.ts';

const scrypt = promisify(scryptCb) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;
const sha256 = (token: string) => createHash('sha256').update(token).digest('hex');
const newToken = () => randomBytes(32).toString('base64url');
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL = 254; // längere gibt es nicht (RFC 5321), und EMAIL braucht auf langem Text quadratisch lang
const MIN_PASSWORD = 10;

export type User = { id: number; email: string; name: string; is_admin?: boolean; lang?: string; mails?: boolean };

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${(await scrypt(password, salt, 64)).toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [, salt, key] = stored.split('$');
  const expected = Buffer.from(key, 'base64');
  return timingSafeEqual(await scrypt(password, Buffer.from(salt, 'base64'), expected.length), expected);
}

// nur gehashte Tokens in der DB: ein Dump der Datenbank öffnet keine Sessions
export async function createSession(userId: number): Promise<string> {
  const token = newToken();
  await sql`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (${sha256(token)}, ${userId}, now() + interval '30 days')`;
  return token;
}

export async function userBySession(token: string): Promise<User | undefined> {
  const [user] = await sql<User[]>`
    SELECT u.id, u.email, u.name, u.is_admin, u.lang, u.mails FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ${sha256(token)} AND s.expires_at > now() AND u.suspended_at IS NULL`;
  return user;
}

/** Sprache für Mails, die ohne sein Zutun kommen; seine Oberfläche richtet sich weiter nach Cookie und Browser. */
export async function setUserLang(userId: number, lang: Lang): Promise<void> {
  await sql`UPDATE users SET lang = ${lang} WHERE id = ${userId}`;
}

export async function setMails(userId: number, on: boolean): Promise<void> {
  await sql`UPDATE users SET mails = ${on} WHERE id = ${userId}`;
}

/** Über den Link aus einer Mail, ohne Login. */
export async function unsubscribe(token: string): Promise<void> {
  const [u] = await sql`UPDATE users SET mails = false WHERE mail_token = ${token} RETURNING id`;
  if (!u) throw new Error('Der Link ist ungültig');
}

export async function deleteSession(token: string): Promise<void> {
  await sql`DELETE FROM sessions WHERE token_hash = ${sha256(token)}`;
}

// in Postgres, damit alle Replikas dieselben Fehlversuche sehen; alte Zeilen löscht die Messung (metrics.ts)
const WINDOW_MS = 15 * 60_000;
const MAX_FAILURES = 10; // pro E-Mail und Adresse: von woanders kommt der Besitzer weiter hinein
const MAX_EMAIL_FAILURES = 100; // pro E-Mail über alle Adressen, gegen verteiltes Raten
// pro IP grosszügiger: dahinter können mehrere Leute stecken (NAT), aber sie bremst das Durchprobieren vieler E-Mails
const MAX_IP_FAILURES = 30;

async function blocked(key: string, max: number, now: number): Promise<boolean> {
  const [{ n }] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM login_failures WHERE key = ${key} AND at > ${new Date(now - WINDOW_MS)}`;
  return n >= max;
}

/**
 * Zählt den Versuch, bevor er geprüft wird: sonst kämen gleichzeitige Anfragen alle an der Sperre vorbei, weil noch
 * keine von ihnen gezählt ist. undefined: gesperrt; sonst eine Funktion, die den Versuch wieder streicht.
 */
export async function countAttempt(limits: [key: string, max: number][], now: number): Promise<(() => Promise<void>) | undefined> {
  const rows = await sql<{ id: string }[]>`INSERT INTO login_failures ${sql(limits.map(([key]) => ({ key, at: new Date(now) })))} RETURNING id`;
  const undo = async () => { await sql`DELETE FROM login_failures WHERE id IN ${sql(rows.map((r) => r.id))}`; };
  for (const [key, max] of limits) {
    // der eigene Versuch ist schon dabei; gesperrte zählen nicht, sonst verlängerte jeder die Sperre
    if (await blocked(key, max + 1, now)) {
      await undo();
      return undefined;
    }
  }
  return undo;
}

/**
 * Echte Client-IP: der letzte Eintrag in X-Forwarded-For, der kein Proxy aus SHIPLI_TRUSTED_IPS ist. Jeder Proxy hängt
 * hinten an, wer ihn fragt; davor kann der Client schreiben, was er will (X-Real-Ip auf Port 80 ebenso). Stehen dort nur
 * eigene Proxys, kam die Anfrage durch den Cloudflare-Tunnel, dann steht die Adresse in Cf-Connecting-Ip.
 */
export function clientIp(h: { get(name: string): string | null }, trusted = process.env.SHIPLI_TRUSTED_IPS || '[]'): string | undefined {
  const hops = (h.get('x-forwarded-for') ?? '').split(',').map((ip) => ip.trim()).filter((ip) => isIP(ip));
  const family = (ip: string) => (isIP(ip) === 6 ? 'ipv6' : 'ipv4');
  const proxies = new BlockList();
  for (const cidr of JSON.parse(trusted) as string[]) {
    const [ip, bits] = cidr.split('/');
    proxies.addSubnet(ip, Number(bits ?? (family(ip) === 'ipv6' ? 128 : 32)), family(ip));
  }
  const client = hops.findLast((ip) => !proxies.check(ip, family(ip)));
  if (client || !hops.length) return client;
  const cf = h.get('cf-connecting-ip');
  return cf && isIP(cf) ? cf : hops.at(-1);
}

/** Wofür die Drossel zählt: bei IPv6 das /64, ein einzelner Anschluss hat darin beliebig viele Adressen. */
function throttled(ip: string): string {
  if (isIP(ip) !== 6 || ip.includes('.')) return ip; // mit Punkten: eingepackte IPv4
  const [head, tail] = ip.split('::').map((part) => part.split(':').filter(Boolean));
  const groups = tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

/** ip: echte Client-IP, siehe clientIp. */
export async function login(email: string, password: string, ip?: string, now = Date.now()): Promise<string | undefined> {
  email = email.trim().toLowerCase();
  if (email.length > MAX_EMAIL) return undefined;
  const from = ip && throttled(ip);
  // „email:“ davor: sonst zählte jemand mit der E-Mail „ip:…“ oder „reg:…“ auf die Sperre einer fremden Adresse
  const limits: [string, number][] = [[`email:${email}|${from ?? ''}`, MAX_FAILURES], [`email:${email}`, MAX_EMAIL_FAILURES]];
  if (from) limits.push([`ip:${from}`, MAX_IP_FAILURES]);
  const undo = await countAttempt(limits, now);
  if (!undo) throw new Error('Zu viele Fehlversuche, warte 15 Minuten');
  const token = await checkLogin(email, password);
  if (token) await undo();
  return token;
}

// passt zu keinem Passwort: gerechnet wird auch ohne Konto, sonst verriete die Antwortzeit, welche E-Mails eines haben
const NO_ACCOUNT = `scrypt$${Buffer.alloc(16).toString('base64')}$${Buffer.alloc(64).toString('base64')}`;

async function checkLogin(email: string, password: string): Promise<string | undefined> {
  const [user] = await sql<{ id: number; password_hash: string; suspended_at: Date | null }[]>`
    SELECT id, password_hash, suspended_at FROM users WHERE email = ${email}`;
  const ok = await verifyPassword(password, user?.password_hash ?? NO_ACCOUNT);
  if (!user || !ok) return undefined;
  // erst nach dem richtigen Passwort, sonst verriete die Meldung, welche E-Mails ein Konto haben
  if (user.suspended_at) throw new Error('Dein Konto ist gesperrt, frag den Admin');
  return createSession(user.id);
}

/** Prüft das Passwort eines eingeloggten Users. Eigene Sperre, damit niemand ohne Session sie auslösen kann. */
export async function checkPassword(user: User, password: string): Promise<void> {
  const undo = await countAttempt([[`user:${user.id}`, MAX_FAILURES]], Date.now());
  if (!undo) throw new Error('Zu viele Fehlversuche, warte 15 Minuten');
  const [row] = await sql<{ password_hash: string }[]>`SELECT password_hash FROM users WHERE id = ${user.id}`;
  if (!row || !(await verifyPassword(password, row.password_hash))) throw new Error('Passwort ist falsch');
  await undo();
}

export async function changePassword(user: User, current: string, next: string, keepSession: string): Promise<void> {
  if (next.length < MIN_PASSWORD) throw new Error(`Neues Passwort braucht mindestens ${MIN_PASSWORD} Zeichen`);
  await checkPassword(user, current);
  const hash = await hashPassword(next);
  await sql.begin((tx) => replacePassword(tx, user.id, hash, keepSession));
}

/**
 * Andere Geräte abmelden, API-Tokens widerrufen und offene Links für ein neues Passwort löschen: wer das alte Passwort
 * kannte, soll weder mit seiner Session noch mit einem selbst angelegten Token oder Link weitermachen.
 */
async function replacePassword(tx: TransactionSql, userId: number, hash: string, keepSession?: string): Promise<void> {
  await tx`UPDATE users SET password_hash = ${hash} WHERE id = ${userId}`;
  await tx`DELETE FROM sessions WHERE user_id = ${userId} ${keepSession ? tx`AND token_hash <> ${sha256(keepSession)}` : tx``}`;
  await tx`UPDATE api_tokens SET revoked_at = now() WHERE user_id = ${userId} AND revoked_at IS NULL`;
  await tx`DELETE FROM password_resets WHERE user_id = ${userId}`;
}

// --- Passwort vergessen -------------------------------------------------------

/** Token für /passwort/<token>, 1 Stunde gültig. Wer ihn bekommen darf, entscheidet der Aufrufer. */
export async function createPasswordReset(userId: number): Promise<string> {
  const token = newToken();
  await sql`DELETE FROM password_resets WHERE expires_at < now()`;
  await sql`INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (${sha256(token)}, ${userId}, now() + interval '1 hour')`;
  return token;
}

/**
 * „Passwort vergessen?“, ohne Login erreichbar. Zählt nur den Versuch und gibt zurück, was nach der Antwort läuft (für
 * after()): ob es das Konto gibt, verrät so weder der Text noch die Antwortzeit.
 */
export async function requestPasswordReset(email: string, send: (to: string, token: string) => Promise<void>, ip?: string, now = Date.now()): Promise<() => Promise<void>> {
  email = email.trim().toLowerCase();
  if (email.length > MAX_EMAIL) return async () => {};
  const limits: [string, number][] = [[`reset:${email}`, MAX_REGISTRATIONS]];
  if (ip) limits.push([`reset-ip:${throttled(ip)}`, MAX_REGISTRATIONS]);
  if (!(await countAttempt(limits, now))) throw new Error('Zu viele Anfragen, warte 15 Minuten');
  return async () => {
    const [user] = await sql<{ id: number }[]>`SELECT id FROM users WHERE email = ${email} AND suspended_at IS NULL`;
    if (user) await send(email, await createPasswordReset(user.id));
  };
}

/** Gesperrte Konten bleiben zu, auch mit einem Link von vor der Sperre. */
export async function resetByToken(token: string): Promise<{ email: string } | undefined> {
  const [reset] = await sql<{ email: string }[]>`
    SELECT u.email FROM password_resets r JOIN users u ON u.id = r.user_id
    WHERE r.token_hash = ${sha256(token)} AND r.expires_at > now() AND u.suspended_at IS NULL`;
  return reset;
}

/** Gibt die neue Session zurück. */
export async function resetPassword(token: string, password: string): Promise<string> {
  if (password.length < MIN_PASSWORD) throw new Error(`Passwort braucht mindestens ${MIN_PASSWORD} Zeichen`);
  // vor dem Hash, wie in acceptInvite
  if (!(await resetByToken(token))) throw new Error('Der Link ist abgelaufen oder wurde schon benutzt.');
  const hash = await hashPassword(password);
  const userId = await sql.begin(async (tx) => {
    // löschen statt lesen: bei zwei gleichzeitigen Klicks bekommt nur einer die Zeile
    const [reset] = await tx<{ user_id: number }[]>`
      DELETE FROM password_resets r USING users u
      WHERE r.token_hash = ${sha256(token)} AND r.expires_at > now() AND u.id = r.user_id AND u.suspended_at IS NULL RETURNING r.user_id`;
    if (!reset) throw new Error('Der Link ist abgelaufen oder wurde schon benutzt.');
    await replacePassword(tx, reset.user_id, hash);
    return reset.user_id;
  });
  return createSession(userId);
}

/** Gibt die E-Mail normalisiert zurück. */
function validateNewUser(email: string, name: string): string {
  email = email.trim().toLowerCase();
  if (email.length > MAX_EMAIL || !EMAIL.test(email)) throw new Error(`E-Mail "${email.slice(0, MAX_EMAIL)}" ist ungültig`);
  validateName('User', name);
  // Repos eines Users heissen in zot "<user>/…", und shipli/** ist Shipli selbst vorbehalten
  if (name === 'shipli') throw new Error('Der Name "shipli" ist reserviert');
  return email;
}

async function checkNewUser(email: string, name: string): Promise<string> {
  email = validateNewUser(email, name);
  const [taken] = await sql`SELECT 1 FROM users WHERE email = ${email} OR name = ${name}
    UNION ALL SELECT 1 FROM deleted_names WHERE name = ${name}`;
  if (taken) throw new Error('E-Mail oder Name ist schon vergeben');
  return email;
}

export async function createInvite(email: string, name: string, admin = false, limits: Limits | null = null): Promise<string> {
  name = name.trim().toLowerCase();
  email = await checkNewUser(email, name);
  const token = newToken();
  await sql`INSERT INTO invites (token_hash, email, name, admin, limits, expires_at) VALUES (${sha256(token)}, ${email}, ${name}, ${admin}, ${limits && sql.json(limits)}, now() + interval '7 days')`;
  return token;
}

/** Erster Admin beim allerersten Start (Installer setzt SHIPLI_ADMIN_*); sobald es einen User gibt, passiert nichts. */
export async function createFirstAdmin(email: string, name: string, password: string): Promise<boolean> {
  name = name.trim().toLowerCase();
  validateName('User', name);
  const hash = await hashPassword(password);
  const rows = await sql`
    INSERT INTO users (email, name, password_hash, is_admin)
    SELECT ${email.trim().toLowerCase()}, ${name}, ${hash}, true WHERE NOT EXISTS (SELECT 1 FROM users)
    ON CONFLICT DO NOTHING`; // beide Replikas starten gleichzeitig, sonst bleibt die zweite mit einem Fehler hängen
  return rows.count === 1;
}

export async function inviteByToken(token: string): Promise<{ email: string; name: string } | undefined> {
  const [invite] = await sql<{ email: string; name: string }[]>`
    SELECT email, name FROM invites WHERE token_hash = ${sha256(token)} AND used_at IS NULL AND expires_at > now()`;
  return invite;
}

export async function acceptInvite(token: string, password: string): Promise<string> {
  if (password.length < MIN_PASSWORD) throw new Error(`Passwort braucht mindestens ${MIN_PASSWORD} Zeichen`);
  // vor dem Hash: der kostet rund 30 ms und 16 MB, und die Seite ist ohne Konto erreichbar
  if (!(await inviteByToken(token))) throw new Error('Einladung ungültig oder abgelaufen');
  const passwordHash = await hashPassword(password);
  const userId = await sql.begin(async (tx) => {
    // FOR UPDATE: ein Link lässt sich auch bei zwei gleichzeitigen Klicks nur einmal einlösen
    const [invite] = await tx<{ email: string; name: string; admin: boolean; limits: Limits | null }[]>`
      SELECT email, name, admin, limits FROM invites WHERE token_hash = ${sha256(token)} AND used_at IS NULL AND expires_at > now() FOR UPDATE`;
    if (!invite) throw new Error('Einladung ungültig oder abgelaufen');
    // Einladung von vor der Sperre (Konto danach gelöscht oder von zot-sync nachgetragen)
    const [gone] = await tx`SELECT 1 FROM deleted_names WHERE name = ${invite.name}`;
    if (gone) throw new Error(`Der Name "${invite.name}" ist gesperrt, bitte um eine neue Einladung mit anderem Namen`);
    const [user] = await tx<{ id: number }[]>`
      INSERT INTO users ${tx({ email: invite.email, name: invite.name, password_hash: passwordHash, is_admin: invite.admin, ...invite.limits })} RETURNING id`;
    await tx`UPDATE invites SET used_at = now() WHERE token_hash = ${sha256(token)}`;
    return user.id;
  });
  return createSession(userId);
}

// --- Registrierung ohne Einladung --------------------------------------------

/** invite: nur per Einladung, request: Einladung anfragen, der Admin gibt frei, email: Link per Mail (eine Einladung an sich selbst), open: Konto sofort. */
export const REGISTRATION = ['invite', 'request', 'email', 'open'] as const;
export type Registration = (typeof REGISTRATION)[number];
const MAX_REGISTRATIONS = 5;
const MAX_REQUESTS = 100;
const MAX_MESSAGE = 500;

export async function getRegistration(): Promise<Registration> {
  const [row] = await sql<{ value: Registration }[]>`SELECT value FROM settings WHERE key = 'registration'`;
  // unbekannter Wert (z. B. nach einem Rollback) heisst zu, nicht offen
  return row && REGISTRATION.includes(row.value) ? row.value : 'invite';
}

export async function setRegistration(mode: string, mailReady: boolean): Promise<void> {
  if (!REGISTRATION.includes(mode as Registration)) throw new Error(`Unbekannte Art der Registrierung: ${mode}`);
  if (mode === 'email' && !mailReady) throw new Error('Für Bestätigung per E-Mail fehlt SHIPLI_SMTP_URL');
  await sql`INSERT INTO settings (key, value) VALUES ('registration', ${sql.json(mode)})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
}

/**
 * Gibt bei "open" die Session zurück, bei "email" den Einladungstoken für die Mail, bei "request" nur, ob die Anfrage neu ist.
 * Jeder Versuch zählt pro IP, damit niemand massenhaft Konten anlegt oder Mails an fremde Adressen auslöst.
 */
export async function register(
  input: { email: string; name: string; password: string; message?: string; lang?: string },
  ip?: string,
  now = Date.now(),
): Promise<{ session: string } | { invite: string; email: string } | { requested: boolean }> {
  const mode = await getRegistration();
  if (mode === 'invite') throw new Error('Shipli läuft nur auf Einladung');
  if (ip && !(await countAttempt([[`reg:${throttled(ip)}`, MAX_REGISTRATIONS]], now))) {
    throw new Error('Zu viele Registrierungen von dieser Adresse, warte 15 Minuten');
  }
  const name = input.name.trim().toLowerCase();
  if (mode === 'email') {
    const email = input.email.trim().toLowerCase();
    return { invite: await createInvite(email, name), email };
  }
  if (mode === 'request') return { requested: await requestInvite(input.email, name, input.message ?? '', input.lang ?? 'en') };
  if (input.password.length < MIN_PASSWORD) throw new Error(`Passwort braucht mindestens ${MIN_PASSWORD} Zeichen`);
  const email = await checkNewUser(input.email, name);
  const [user] = await sql<{ id: number }[]>`
    INSERT INTO users (email, name, password_hash) VALUES (${email}, ${name}, ${await hashPassword(input.password)}) RETURNING id`;
  return { session: await createSession(user.id) };
}

/** false: von dieser E-Mail liegt schon eine Anfrage vor, sie bleibt unverändert. */
async function requestInvite(email: string, name: string, message: string, lang: string): Promise<boolean> {
  email = validateNewUser(email, name);
  message = message.trim();
  if (message.length > MAX_MESSAGE) throw new Error(`Nachricht darf höchstens ${MAX_MESSAGE} Zeichen haben`);
  // Namen stehen in den Adressen der Apps, sind also öffentlich. Dass eine E-Mail ein Konto hat, erfährt nur der Admin
  const [taken] = await sql`SELECT 1 FROM users WHERE name = ${name} UNION ALL SELECT 1 FROM deleted_names WHERE name = ${name}`;
  if (taken) throw new Error(`Der Name "${name}" ist schon vergeben`);
  const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM invite_requests`;
  if (n >= MAX_REQUESTS) throw new Error('Zurzeit sind zu viele Anfragen offen, versuch es später nochmals');
  const rows = await sql`INSERT INTO invite_requests (email, name, message, lang) VALUES (${email}, ${name}, ${message}, ${lang}) ON CONFLICT (email) DO NOTHING`;
  return rows.count === 1;
}

export type InviteRequest = { id: number; email: string; name: string; message: string; lang: string; created_at: Date };

export async function listInviteRequests(): Promise<InviteRequest[]> {
  return sql<InviteRequest[]>`SELECT * FROM invite_requests ORDER BY created_at`;
}

/** Macht aus der Anfrage eine Einladung. Scheitert das (Name inzwischen vergeben), bleibt die Anfrage stehen. */
export async function approveInviteRequest(id: number, limits: Limits): Promise<InviteRequest & { token: string }> {
  validateLimits(limits);
  return sql.begin(async (tx) => {
    const [request] = await tx<InviteRequest[]>`DELETE FROM invite_requests WHERE id = ${id} RETURNING *`;
    if (!request) throw new Error('Anfrage nicht mehr da, vermutlich schon erledigt');
    return { ...request, token: await createInvite(request.email, request.name, false, limits) };
  });
}

export async function rejectInviteRequest(id: number): Promise<void> {
  await sql`DELETE FROM invite_requests WHERE id = ${id}`;
}

/** Wer von neuen Anfragen erfährt. */
export async function adminContacts(): Promise<{ email: string; lang: string }[]> {
  return sql<{ email: string; lang: string }[]>`SELECT email, lang FROM users WHERE is_admin AND suspended_at IS NULL`;
}

// --- API-Tokens für MCP -----------------------------------------------------

// „Nur lesen“ steht im Token selbst statt in einer Spalte: ein älteres Shipli (Update, Zurückrollen) kennt die Form nicht
// und lehnt ihn ab, statt ihm alle Rechte zu geben. Wer „ro_“ wegnimmt, hat einen anderen Hash
const API_TOKEN = /^shipli_(ro_)?[A-Za-z0-9_-]{43}$/;
const MAX_TOKENS = 5;

export type ApiToken = { id: number; name: string; prefix: string; read_only: boolean; created_at: Date; expires_at: Date; last_used_at: Date | null };
export type TokenUser = User & { token_id: number; read_only: boolean };

/** Gibt den Token einmal zurück; gespeichert werden nur Hash und Präfix. Gilt 90 Tage. */
export async function createApiToken(userId: number, name: string, readOnly = false): Promise<string> {
  name = name.trim();
  if (!name || name.length > 40) throw new Error('Name des Tokens: 1 bis 40 Zeichen, z. B. „laptop-claude“');
  const token = `shipli_${readOnly ? 'ro_' : ''}${newToken()}`;
  await sql.begin(async (tx) => {
    // FOR UPDATE: zwei gleichzeitige Formulare können die Grenze nicht gemeinsam überschreiten
    await tx`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    const [{ n }] = await tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM api_tokens WHERE user_id = ${userId} AND revoked_at IS NULL AND expires_at > now()`;
    if (n >= MAX_TOKENS) throw new Error(`Du hast schon ${MAX_TOKENS} Tokens. Widerrufe zuerst einen alten.`);
    await tx`INSERT INTO api_tokens (user_id, name, token_hash, prefix, expires_at)
      VALUES (${userId}, ${name}, ${sha256(token)}, ${token.slice(0, readOnly ? 15 : 12)}, now() + interval '90 days')`;
  });
  return token;
}

export async function listApiTokens(userId: number): Promise<ApiToken[]> {
  return sql<ApiToken[]>`SELECT id, name, prefix, length(prefix) > 12 AS read_only, created_at, expires_at, last_used_at FROM api_tokens
    WHERE user_id = ${userId} AND revoked_at IS NULL AND expires_at > now() ORDER BY created_at`;
}

export async function revokeApiToken(userId: number, tokenId: number): Promise<void> {
  await sql`UPDATE api_tokens SET revoked_at = now() WHERE id = ${tokenId} AND user_id = ${userId} AND revoked_at IS NULL`;
}

/**
 * header: "Authorization" der Anfrage. Ohne is_admin: über MCP gelten auch für Admins die Rechte eines normalen Users.
 * Verglichen wird nur der sha256-Hash; ein Timing-Leck verrät so nichts über den Token selbst (wie bei sessions).
 */
export async function userByApiToken(header: string | null, ip?: string, now = Date.now()): Promise<TokenUser | undefined> {
  // eigener Schlüssel, damit ein kaputter Agent nicht das Login-Formular derselben IP sperrt
  const key = ip && `mcp:${throttled(ip)}`;
  const [token, readOnly] = header?.match(/^Bearer\s+(\S+)$/i)?.[1].match(API_TOKEN) ?? [];
  const [user] = token
    ? await sql<Omit<TokenUser, 'read_only'>[]>`
      WITH t AS (UPDATE api_tokens SET last_used_at = now()
        WHERE token_hash = ${sha256(token)} AND revoked_at IS NULL AND expires_at > now() RETURNING id, user_id)
      SELECT u.id, u.email, u.name, t.id AS token_id FROM t JOIN users u ON u.id = t.user_id WHERE u.suspended_at IS NULL`
    : [];
  // erst danach: alle User von claude.ai kommen von denselben Adressen, der abgelaufene Token von einem darf die anderen
  // nicht aussperren. Erraten lässt sich ein Token mit 256 Bit ohnehin nicht
  if (user) return { ...user, read_only: !!readOnly };
  if (key && (await blocked(key, MAX_IP_FAILURES, now))) throw new Error('Zu viele falsche Tokens von dieser Adresse, warte 15 Minuten');
  if (header && key) await sql`INSERT INTO login_failures (key, at) VALUES (${key}, ${new Date(now)})`;
  return undefined;
}

export type UserOverview = { id: number; name: string; email: string; is_admin: boolean; created_at: Date; suspended_at: Date | null; projects: number };

export async function listUsers(): Promise<UserOverview[]> {
  return sql<UserOverview[]>`
    SELECT u.id, u.name, u.email, u.is_admin, u.created_at, u.suspended_at, count(p.id)::int AS projects
    FROM users u LEFT JOIN projects p ON p.user_id = u.id
    GROUP BY u.id ORDER BY u.created_at`;
}
