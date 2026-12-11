import { definePlugin, Field, findModule } from 'millennium';
import { useState } from 'react';

// ---------------------------------------------------------------------------
// Steam Native Notifications
//
// Goal: every Steam / Millennium notification is forwarded to a native
// desktop notification and the in-client toast is suppressed, while Steam's
// notification tray (bell feed) and sounds are left alone.
//
// Mechanism: a served-JS patch (backend/main.lua) calls
// `onProcessNotification(settings, notification, change)` at the very entry
// of NotificationStore.ProcessNotification. The hook extracts title/body
// from the payload, forwards it natively (local helper daemon -> notify-send,
// backend RPC as fallback), and returns true to make the patch clone the
// settings with `showToast: false` -- the original body then still records
// the notification in the tray and plays the sound, but shows no toast.
// Types: EClientNotificationType numbers from steamui module 15696;
// server types are ESteamNotificationType (module 38790). English templates
// mirror shared_english/steamui_english locale strings (hardcoded, see
// extractClient/extractServer).
// ---------------------------------------------------------------------------

const PREFIX = '[SNN]';

// No master on/off toggle here: disabling the plugin in Millennium is the
// switch (it unloads this frontend and the served-JS patch entirely).
const state = {
	suppressInClient: true,
	forwardMillenniumPayload: true,
};

const SETTINGS_KEY = '__snn_settings_v1';
try {
	const raw = window.localStorage.getItem(SETTINGS_KEY);
	if (raw) Object.assign(state, JSON.parse(raw));
} catch {
	/* defaults */
}
function savePersistedState() {
	try {
		window.localStorage.setItem(
			SETTINGS_KEY,
			JSON.stringify({
				suppressInClient: state.suppressInClient,
				forwardMillenniumPayload: state.forwardMillenniumPayload,
			}),
		);
	} catch {
		/* ignore */
	}
}

// Helper reachability for the suppression decision: suppressing the Steam
// toast is only safe when the helper is believed up. Unknown (before the
// first probe/result) is optimistic; a failed forward flips to down, and a
// success flips back up. When down, handled notifications keep their
// in-client toast instead of vanishing.
let helperHealth: 'unknown' | 'up' | 'down' = 'unknown';
function helperConsideredUp(): boolean {
	return helperHealth !== 'down';
}
async function probeHelper() {
	const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
	const timer = controller ? window.setTimeout(() => controller.abort(), 2000) : undefined;
	try {
		const resp = await fetch('http://127.0.0.1:18099/health', controller ? { signal: controller.signal } : undefined);
		helperHealth = resp.ok ? 'up' : 'down';
	} catch {
		helperHealth = 'down';
	} finally {
		if (timer !== undefined) window.clearTimeout(timer);
	}
}

const forwarded = new Map<string, { title: string; body: string; via: string }>();

function log(...args: any[]) {
	console.log(PREFIX, ...args);
}

function notifId(notif: any): string {
	return String(notif?.notificationID ?? notif?.nNotificationID ?? '');
}

function errText(e: any): string {
	return e instanceof Error ? `${e.name}: ${e.message}` : String(e);
}

// --- payload extraction ----------------------------------------------------

// --- resolvers (friend / app display names) --------------------------------

let appModuleCache: any = undefined;

function accountIdOf(id: string | number): number | undefined {
	try {
		const s = String(id);
		if (/^\d+$/.test(s)) {
			const v = BigInt(s);
			// SteamID64 (individual, universe 1) -> accountID; plain accountIDs pass through.
			const account = v > 4294967295n ? v - 76561197960265728n : v;
			return Number(account);
		}
		const n = Number(id);
		return Number.isFinite(n) ? n : undefined;
	} catch {
		return undefined;
	}
}

function friendStateSync(id: string | number | undefined): any {
	if (id === undefined || id === null || id === '') return undefined;
	try {
		const fs: any = (window as any).friendStore;
		const accountId = accountIdOf(id);
		if (!fs?.GetFriendState || accountId === undefined) return undefined;
		return fs.GetFriendState(accountId);
	} catch {
		return undefined;
	}
}

function friendNameSync(id: string | number | undefined): string | undefined {
	const st: any = friendStateSync(id);
	return st?.display_name || st?.persona?.m_strPlayerName || st?.persona?.player_name || undefined;
}

function selfSteamId64(): string | undefined {
	try {
		const fs: any = (window as any).friendStore;
		const cur: any = fs?.currentUserSteamID;
		if (!cur) return undefined;
		if (typeof cur === 'string' && /^\d+$/.test(cur)) return cur;
		if (typeof cur.ConvertTo64BitString === 'function') return String(cur.ConvertTo64BitString());
		const acct = typeof cur.GetAccountID === 'function' ? cur.GetAccountID() : undefined;
		if (typeof acct === 'number' && acct > 0) return String(acct);
		const s = typeof cur.toString === 'function' ? cur.toString() : '';
		if (/^\d+$/.test(s)) return s;
	} catch {
		/* best effort */
	}
	return undefined;
}

function controllerNameSync(index: any): string | undefined {
	try {
		const cs: any = (window as any).ControllerStore;
		if (!cs) return undefined;
		const nameOf = (c: any): string | undefined => {
			const n = c?.strName || c?.name || c?.displayName || c?.m_strName;
			return n ? String(n) : undefined;
		};
		const idx = Number(index);
		const byIndex = cs.GetControllerByIndex?.(index) ?? cs.getControllerByIndex?.(index);
		const direct = nameOf(byIndex);
		if (direct) return direct;
		let controllersList: any[] | undefined;
		try {
			const fetched = cs.GetControllers?.();
			if (Array.isArray(fetched)) controllersList = fetched;
		} catch {
			/* ignore */
		}
		const list = controllersList || cs.m_rgControllers || cs.Controllers || cs.controllers || cs.m_controllers;
		if (Array.isArray(list)) {
			const found =
				list.find(
					(x: any) =>
						x?.nControllerIndex === idx || x?.index === idx || x?.m_unControllerIndex === idx || x?.nIndex === idx,
				) ?? list[idx];
			return nameOf(found);
		}
	} catch {
		/* best effort */
	}
	return undefined;
}

const appDetailsCache = new Map<number, string>();
const appDetailsInflight = new Set<number>();
// Lookup failures are negative-cached briefly: once a lookup exhausts its
// polling, re-kicking it on every notification (and holding finalizeText
// open waiting for it) is wasted work; retry after the TTL instead.
const APP_NEGATIVE_TTL_MS = 5 * 60 * 1000;
const appDetailsFailedAt = new Map<number, number>();
function appLookupSettled(appid: number): boolean {
	const t = appDetailsFailedAt.get(appid);
	return t !== undefined && Date.now() - t < APP_NEGATIVE_TTL_MS;
}

function nameFromDetails(d: any): string | undefined {
	return d?.strDisplayName || d?.strName || d?.name || d?.display_name || d?.app_name || d?.data?.name || undefined;
}

function kickAppDetails(appid: number) {
	if (appDetailsCache.has(appid) || appDetailsInflight.has(appid) || appLookupSettled(appid)) return;
	appDetailsInflight.add(appid);
	try {
		const store: any = (window as any).appDetailsStore;
		const tryGet = (): boolean => {
			const name = nameFromDetails(store?.GetAppDetails?.(appid));
			if (name) {
				appDetailsCache.set(appid, String(name));
				appDetailsFailedAt.delete(appid);
				return true;
			}
			return false;
		};
		if (tryGet()) {
			appDetailsInflight.delete(appid);
			return;
		}
		// Unowned/uncached app: ask the store to fetch details, then poll.
		let attempts = 0;
		const poll = () => {
			if (tryGet()) {
				appDetailsInflight.delete(appid);
			} else if (attempts++ >= 20) {
				appDetailsFailedAt.set(appid, Date.now());
				appDetailsInflight.delete(appid);
			} else {
				window.setTimeout(poll, 500);
			}
		};
		const req: any = store?.RequestAppDetails?.(appid);
		if (req && typeof req.then === 'function') req.then(poll).catch(poll);
		else poll();
	} catch {
		appDetailsInflight.delete(appid);
	}
}

function getAppModule(): any {
	if (appModuleCache === undefined) {
		const m: any = findModule((mm: any) => {
			try {
				return typeof mm?.tw?.GetAppOverviewByAppID === 'function';
			} catch {
				return false;
			}
		});
		appModuleCache = m?.tw ?? null;
	}
	return appModuleCache;
}

function appNameSync(appid: number | undefined): string | undefined {
	if (!appid) return undefined;
	try {
		const ov: any = getAppModule()?.GetAppOverviewByAppID?.(appid);
		let name = ov?.display_name || ov?.name || appDetailsCache.get(appid);
		if (!name) {
			name = nameFromDetails((window as any).appDetailsStore?.GetAppDetails?.(appid));
			if (name) appDetailsCache.set(appid, String(name));
		}
		if (!name) kickAppDetails(appid);
		return name || undefined;
	} catch {
		return undefined;
	}
}

// --- localization (Steam locale module via findModule) ---------------------

let locModuleCache: any = undefined;

function getLocModule(): any {
	if (locModuleCache === undefined) {
		const m: any = findModule((mm: any) => {
			try {
				return typeof mm?.we === 'function' && typeof mm?.oW === 'function';
			} catch {
				return false;
			}
		});
		locModuleCache = m ?? null;
	}
	return locModuleCache;
}

function substitute(template: string, args: any[]): string {
	return template.replace(/%(\d+)\$s/g, (_m, n) => {
		const v = args[Number(n) - 1];
		return v !== undefined && v !== null ? String(v) : `%${n}$s`;
	});
}

// Localized string with hardcoded English fallback. `fallback` uses %1$s
// placeholders. Falls back when the locale module is unavailable, the key
// is unknown (module returns the key), or substitution is incomplete.
function L(key: string, fallback: string, ...args: any[]): string {
	try {
		const lm = getLocModule();
		if (lm?.we) {
			const out = String(lm.we(key, ...args));
			if (out && out !== key && !/%\d+\$s/.test(out)) {
				return out.replace(/<\/?\d+>/g, '');
			}
		}
	} catch {
		/* fall through */
	}
	return substitute(fallback, args);
}

// --- store package/bundle name resolution (requested-game notifications) ---

const packageNameCache = new Map<string, string>();
const packageInflight = new Set<string>();
const packageFailedAt = new Map<string, number>();
function packageLookupSettled(kind: 'pkg' | 'bundle', id: string): boolean {
	const t = packageFailedAt.get(`${kind}:${id}`);
	return t !== undefined && Date.now() - t < APP_NEGATIVE_TTL_MS;
}

function kickPackageLookup(kind: 'pkg' | 'bundle', id: string) {
	const cacheKey = `${kind}:${id}`;
	if (packageNameCache.has(cacheKey) || packageInflight.has(cacheKey) || packageLookupSettled(kind, id)) return;
	packageInflight.add(cacheKey);
	try {
		const sc: any = (window as any).StoreItemCache;
		const numId = Number(id);
		const nameOf = (): string | undefined => {
			try {
				const obj: any = kind === 'pkg' ? sc?.GetPackage?.(numId) : sc?.GetBundle?.(numId);
				const name = obj?.strName || obj?.name || obj?.display_name || obj?.package_name;
				return name ? String(name) : undefined;
			} catch {
				return undefined;
			}
		};
		if (nameOf()) {
			packageNameCache.set(cacheKey, nameOf() as string);
			packageFailedAt.delete(cacheKey);
			packageInflight.delete(cacheKey);
			return;
		}
		const queue = kind === 'pkg' ? sc?.QueuePackageRequest?.(numId) : sc?.QueueBundleRequest?.(numId);
		let attempts = 0;
		const poll = () => {
			const name = nameOf();
			if (name) {
				packageNameCache.set(cacheKey, name);
				packageFailedAt.delete(cacheKey);
				packageInflight.delete(cacheKey);
			} else if (attempts++ < 20) {
				window.setTimeout(poll, 500);
			} else {
				packageFailedAt.set(cacheKey, Date.now());
				packageInflight.delete(cacheKey);
			}
		};
		if (queue && typeof queue.then === 'function') queue.then(poll).catch(poll);
		else poll();
	} catch {
		packageInflight.delete(cacheKey);
	}
}

function packageNameSync(kind: 'pkg' | 'bundle', id: string): string | undefined {
	const cacheKey = `${kind}:${id}`;
	const cached = packageNameCache.get(cacheKey);
	if (!cached) kickPackageLookup(kind, id);
	return cached;
}

// Extraction results may embed tokens resolved asynchronously (friend/app
// stores can still be loading when the hook runs at notification entry):
//   {{friend:<steamid64-or-accountid>}}  {{app:<appid>}}
const friendToken = (id: string | number) => `{{friend:${id}}}`;
const appToken = (appid: number) => `{{app:${appid}}}`;
const avatarToken = (id: string | number) => `{{avatar:${id}}}`;
const appImgToken = (appid: number) => `{{appimg:${appid}}}`;
const controllerToken = (index: any) => `{{controller:${index}}}`;

function resolveImageSync(image: string | undefined): string | undefined {
	if (!image) return undefined;
	const av = /^\{\{avatar:([^}]+)\}\}$/.exec(image);
	if (av) {
		const st: any = friendStateSync(av[1]);
		return st?.persona?.avatar_url_medium || st?.persona?.avatar_full_url || undefined;
	}
	const ai = /^\{\{appimg:(\d+)\}\}$/.exec(image);
	if (ai) {
		const appid = Number(ai[1]);
		if (!appid) return undefined;
		try {
			const ov: any = getAppModule()?.GetAppOverviewByAppID?.(appid);
			const u = ov?.strCapsuleUrl || ov?.capsule_url || ov?.header_url || ov?.strHeaderUrl || ov?.img_url || ov?.icon_url;
			if (u) return String(u);
		} catch {
			/* fall through to pattern URL */
		}
		return `https://cdn.cloudflare.steamstatic.com/steam/apps/${appid}/header.jpg`;
	}
	return /^https:\/\//i.test(image) ? image : undefined;
}

function resolveTokensSync(text: string): { text: string; unresolved: boolean } {
	let unresolved = false;
	const out = text
		.replace(/\{\{friend:([^}]+)\}\}/g, (_m, id) => {
			const name = friendNameSync(id);
			if (!name) unresolved = true;
			return name ?? 'A friend';
		})
		.replace(/\{\{app:(\d+)\}\}/g, (_m, appid) => {
			const name = appNameSync(Number(appid));
			// A recently-failed lookup is settled: waiting longer won't help,
			// so finalizeText can send with the fallback instead of polling.
			if (!name && !appLookupSettled(Number(appid))) unresolved = true;
			return name ?? '';
		})
		.replace(/\{\{controller:([^}]+)\}\}/g, (_m, index) => {
			const name = controllerNameSync(index);
			if (!name) unresolved = true;
			return name ?? 'Controller';
		})
		.replace(/\{\{(pkg|bundle):([^}]+)\}\}/g, (_m, kind, id) => {
			const name = packageNameSync(kind, String(id));
			if (!name && !packageLookupSettled(kind, String(id))) unresolved = true;
			return name ?? '';
		});
	return { text: out, unresolved };
}

async function finalizeText(original: Extracted): Promise<Extracted> {
	let title = original.title;
	let body = original.body;
	let image = resolveImageSync(original.image);
	// Re-derive from the original tokens each round: resolveTokensSync
	// substitutes fallbacks, so a resolved name only sticks via `original`.
	// Bounded at ~2s: stores that haven't resolved by then use fallbacks
	// (the background kickAppDetails/package polling still warms the cache
	// for later notifications, and failures are negative-cached above).
	for (let attempt = 0; attempt < 8; attempt++) {
		const ot = resolveTokensSync(original.title);
		const ob = resolveTokensSync(original.body);
		title = ot.text;
		body = ob.text;
		image = resolveImageSync(original.image);
		if (!ot.unresolved && !ob.unresolved && (!original.image || !!image)) break;
		await new Promise((r) => window.setTimeout(r, 250));
	}
	return { title, body, image, urgency: original.urgency, actionUrl: original.actionUrl };
}

// --- payload field helpers ---------------------------------------------------

function field(data: any, name: string): any {
	try {
		const v = data?.[name];
		if (typeof v === 'function') return v.call(data);
		return v;
	} catch {
		return undefined;
	}
}

function parseBodyData(item: any): Record<string, any> {
	try {
		const raw = item?.body_data;
		if (typeof raw === 'string' && raw) return JSON.parse(raw);
		if (raw && typeof raw === 'object') return raw;
	} catch {
		/* fall through */
	}
	return {};
}

function str(v: any): string {
	return v === undefined || v === null ? '' : String(v);
}

// --- extraction --------------------------------------------------------------
// Returns {title, body} (possibly with {{friend:..}}/{{app:..}} tokens) or
// undefined when the type is not handled -- unhandled notifications keep
// their in-client toast and are not forwarded.

type Extracted = { title: string; body: string; image?: string; urgency?: string; actionUrl?: string };

function extractMillennium(notif: any): Extracted | undefined {
	const data = notif?.data;
	if (!data || typeof data !== 'object') return undefined;
	if (!(data.millennium === true || notif.millennium === true)) return undefined;
	if (typeof data.title !== 'string' || data.title === '') return undefined;
	return { title: data.title, body: typeof data.body === 'string' ? data.body : '' };
}

// Client notifications: keyed by EClientNotificationType (numeric).
// Types that Steam renders as server notifications (no proto) arrive with
// eSource=2 and are handled by extractServer instead. Titles/bodies are
// localized via L() (Steam locale module) with English fallbacks.

function fmtDuration(totalSeconds: any): string {
	const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const sec = s % 60;
	const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
	return `${h > 0 ? `${h}:` : ''}${mm}:${String(sec).padStart(2, '0')}`;
}

function profileUrl(id: any): string | undefined {
	const acct = accountIdOf(id);
	if (acct === undefined) return undefined;
	return `https://steamcommunity.com/profiles/${(BigInt(acct) + 76561197960265728n).toString()}/`;
}

function appUrl(appid: any): string | undefined {
	const n = Number(appid);
	return n > 0 ? `https://store.steampowered.com/app/${n}/` : undefined;
}

function extractClient(notif: any): Extracted | undefined {
	const data = notif?.data;
	if (!data || typeof data !== 'object') return undefined;
	switch (Number(notif.eType)) {
		case 1: { // DownloadComplete: appid, dlc_appid, remote_client_name
			const appid = Number(field(data, 'appid'));
			const dlc = Number(field(data, 'dlc_appid'));
			const remote = str(field(data, 'remote_client_name'));
			return {
				title: remote
					? L('#Notification_DownloadComplete_Title_RemoteClient', 'Download Complete on %1$s', remote)
					: L('#Notification_DownloadComplete_Title', 'Download Complete'),
				body: appToken(dlc || appid),
				image: appImgToken(appid),
				actionUrl: appUrl(dlc || appid),
			};
		}
		case 3: { // FriendInGame: steamid, game_name
			const sid = str(field(data, 'steamid'));
			const game = str(field(data, 'game_name'));
			return {
				title: friendToken(sid),
				body: game ? L('#Notification_FriendInGame_Body_Short', 'Playing: %1$s', game) : 'is now playing a game',
				image: avatarToken(sid),
				actionUrl: profileUrl(sid),
			};
		}
		case 4: { // FriendOnline: steamid
			const sid = str(field(data, 'steamid'));
			return {
				title: friendToken(sid),
				body: L('#Notification_FriendOnline_Body_Short', 'Friend is now online'),
				image: avatarToken(sid),
				actionUrl: profileUrl(sid),
			};
		}
		case 5: { // Achievement: appid, name, description, image_url, achieved, progress
			const appid = Number(field(data, 'appid'));
			const name = str(field(data, 'name'));
			const desc = str(field(data, 'description'));
			let body = desc;
			const max = field(data, 'max_progress');
			if (!field(data, 'achieved') && typeof max === 'number' && max > 0) {
				const cur = field(data, 'current_progress');
				const fmt = (n: any) => (typeof n === 'number' ? String(Math.round(n * 100) / 100) : String(n ?? ''));
				body = body ? `${body} (${fmt(cur)}/${fmt(max)})` : `(${fmt(cur)}/${fmt(max)})`;
			}
			const img = str(field(data, 'image_url'));
			return {
				title: name || L('#Notification_Achievement_Title', 'Achievement'),
				body: body || appToken(appid),
				image: img || appImgToken(appid),
				actionUrl: appUrl(appid),
			};
		}
		case 6: { // LowBattery (device): pct_remaining (0..1)
			const pct = Math.round((Number(field(data, 'pct_remaining')) || 0) * 100);
			return { title: L('#Notification_BatteryLow', 'Device battery low'), body: `${pct}%` };
		}
		case 7: { // SystemUpdate: type (1=download available, 2=restart required)
			return Number(field(data, 'type')) === 2
				? {
						title: L('#Notification_SystemUpdateRestart_Title', 'Restart Required'),
						body: L('#Notification_SystemUpdateRestart_Body', 'Please restart Steam to apply the latest update'),
					}
				: {
						title: L('#Notification_SystemUpdateAvailable_Title', 'Update Available'),
						body: L('#Notification_SystemUpdateAvailable_Body', 'A Steam update is available and ready for download'),
					};
		}
		case 8: { // FriendMessage: steamid, body (component uses resolved sender name)
			const sid = str(field(data, 'steamid'));
			return {
				title: friendToken(sid),
				body: str(field(data, 'body')),
				image: avatarToken(sid),
				actionUrl: profileUrl(sid),
			};
		}
		case 9: { // GroupChatMessage: steamid_sender, title, body
			const sender = str(field(data, 'steamid_sender'));
			const msg = str(field(data, 'body'));
			return {
				title: str(field(data, 'title')) || L('#Notification_GroupMessage_Title', 'Group Message'),
				body: msg ? `${friendToken(sender)}: ${msg}` : friendToken(sender),
				image: avatarToken(sender),
				actionUrl: 'https://steamcommunity.com/chat/',
			};
		}
		case 10: { // FriendInviteRollup: new_invite_count
			const count = Number(field(data, 'new_invite_count')) || 0;
			return {
				title: L('#Notification_FriendInviteRollup_Title', 'Friend Requests'),
				body: L('#Notification_FriendInviteRollup_Body', 'You have %1$s new friend requests', count),
				actionUrl: 'https://steamcommunity.com/my/friends/pending',
			};
		}
		case 12: { // FamilySharingStopPlaying: accountid_owner, seconds_remaining, appid
			const owner = field(data, 'accountid_owner');
			const minutes = Math.floor((Number(field(data, 'seconds_remaining')) || 0) / 60);
			return {
				title: L('#Notification_FamilySharing_Title', 'Family Sharing'),
				body: L(
					'#Notification_FamilySharingAuthorization_StopPlaying',
					'%1$s needs this shared game back! You have %2$s minutes of playtime remaining...',
					friendToken(owner),
					minutes,
				),
				image: appImgToken(Number(field(data, 'appid'))),
				actionUrl: appUrl(field(data, 'appid')),
			};
		}
		case 14: { // Screenshot: screenshot_handle, description, local_url (app via store unavailable)
			const desc = str(field(data, 'description'));
			const localUrl = str(field(data, 'local_url'));
			return {
				title: desc && !desc.startsWith('#') ? desc : 'Screenshot',
				body: '',
				image: /^https:\/\//i.test(localUrl) ? localUrl : undefined,
			};
		}
		case 15: { // CloudSyncFailure: appid
			const appid = Number(field(data, 'appid'));
			return {
				title: L('#Notification_CloudSyncFailure_Title', 'Cloud Error'),
				body: appToken(appid),
				image: appImgToken(appid),
				actionUrl: appUrl(appid),
			};
		}
		case 16: { // CloudSyncConflict: appid
			const appid = Number(field(data, 'appid'));
			return {
				title: L('#Notification_CloudSyncConflict_Title', 'Cloud Conflict'),
				body: appToken(appid),
				image: appImgToken(appid),
				actionUrl: appUrl(appid),
			};
		}
		case 17: { // IncomingVoiceChat: steamid
			const sid = str(field(data, 'steamid'));
			return {
				title: L('#Notification_IncomingVoiceChat', 'Voice Chat Request'),
				body: friendToken(sid),
				image: avatarToken(sid),
				actionUrl: profileUrl(sid),
			};
		}
		case 18: // SteamDeckRewards (e9): fixed text, no proto fields used by component
			return {
				title: L('#Notification_SteamDeckRewards_Title', 'Steam Deck Rewards'),
				body: L('#Notification_SteamDeckRewards_Body', 'You have unclaimed rewards!'),
			};
		case 21: // HardwareSurveyPending: folder_index (unused by component)
			return {
				title: L('#Notification_HardwareSurveyPending_Title', 'Valve Hardware Survey'),
				body: L('#Notification_HardwareSurveyPending_Body', 'Take the hardware survey!'),
			};
		case 22: // LowDiskSpace: folder_index
			return { title: L('#QuickAccess_Tab_Notifications_LowDiskSpace', 'LOW DISK SPACE'), body: '' };
		case 23: { // BatteryTemperature: temperature, notification_type ("low"|"high"|"normal")
			const t = str(field(data, 'notification_type'));
			if (t === 'low') {
				return {
					title: 'Too cold',
					body: L('#Notification_BatteryTemperature_Low_Desc', 'Performance reduced until temperature increases'),
				};
			}
			if (t === 'high') {
				return {
					title: 'Too hot',
					body: L('#Notification_BatteryTemperature_High_Desc', 'Performance reduced until temperature decreases'),
				};
			}
			return {
				title: L('#Notification_BatteryTemperature_Normal', 'System temperature normal'),
				body: L('#Notification_BatteryTemperature_Normal_Desc', 'Performance no longer reduced'),
			};
		}
		case 24: // DockUnsupportedFirmware (On): appid, peer_name (component uses fixed text)
			return {
				title: L('#Notification_DockUnsupportedFirmware_Title', 'Docking Station Update Available'),
				body: L('#Notification_DockUnsupportedFirmware_Body', 'Tap to apply'),
			};
		case 26: // CannotReadControllerGuideButton (uo): controller_index
			return {
				title: L('#Notification_CannotReadControllerGuideButton_Title', 'Xbox Controller Issue'),
				body: L(
					'#Notification_CannotReadControllerGuideButton_Body',
					'Steam is unable to read the Xbox button of your Xbox controller to open the Overlay or Quick Access Menu from the controller.',
				),
			};
		case 33: // OverlaySplashScreen (UU): broadcast_permission
			return {
				title: 'Steam Overlay',
				body: L('#Notification_OverlayGeneric', 'Access Steam features from the overlay while playing.'),
			};
		case 34: { // BroadcastAvailableToWatch (BP): broadcast_permission (1=friends per component enum guess)
			const perm = field(data, 'broadcast_permission');
			return {
				title: L('#Notification_BroadcastAvailableToWatch_Title', 'Broadcasting is enabled!'),
				body:
					Number(perm) === 1
						? L('#Notification_OverlaySplashScreen_Friends', 'Your friends can join your broadcast at any time.')
						: L('#Notification_OverlaySplashScreen_Public', 'Someone can join your broadcast at any time.'),
			};
		}
		case 35: { // TimedTrialRemaining (Gx): appid, icon, offline, allowed_seconds, played_seconds
			const allowed = Number(field(data, 'allowed_seconds')) || 0;
			const played = Number(field(data, 'played_seconds')) || 0;
			const remaining = Math.max(0, allowed - played);
			const minutes = Math.round(remaining / 60);
			let title: string;
			let body: string;
			if (minutes <= 0) {
				title = L('#Notification_TimedTrial_Over', 'Your trial is over now');
				body = L('#Notification_TimedTrial_CloseNow', 'The game will close now');
			} else if (minutes <= 30) {
				title = L('#Notification_TimedTrial_EndsSoon', 'Your trial will end soon');
				body =
					minutes === 1
						? L('#Notification_TimedTrial_CloseSoon', 'The game will close in %1$s minute', minutes)
						: L('#Notification_TimedTrial_CloseSoon_Plural', 'The game will close in %1$s minutes', minutes);
			} else {
				title = L('#Notification_TimedTrial_Enjoy', 'Enjoy your trial');
				body = fmtDuration(remaining);
			}
			if (field(data, 'offline')) title = L('#Notification_TimedTrial_Offline', 'Game trial lost connection');
			const iconUrl = str(field(data, 'icon'));
			const appid = Number(field(data, 'appid'));
			return {
				title,
				body: body ? `${appToken(appid)} — ${body}` : appToken(appid),
				image: /^https:\/\//i.test(iconUrl) ? iconUrl : appImgToken(appid),
				actionUrl: appUrl(appid),
			};
		}
		case 36: // LoginRefresh (Do): component uses fixed text
			return {
				title: 'Steam',
				body: L(
					'#Steam_RefreshLogin_AccountAlreadyLoggedInNeedPasswordToast',
					'This account is signed in elsewhere. Please re-enter your password.',
				),
			};
		case 38: // TimerExpired (v5): controller_index, action_set_name (component uses fixed text)
			return { title: L('#AppOverlay_TimerExpiredNotificationText', 'Timer expired!'), body: '' };
		case 40: { // SteamInputActionSetChanged (DD): controller_index, action_set_name
			const name = str(field(data, 'action_set_name'));
			return {
				title: L('#SteamInput_ChangeActionSet_Toast', 'Action Set Activated'),
				body: name && !name.startsWith('#') ? name : 'Input action set changed',
			};
		}
		case 41: { // RemoteClientConnection (C5): machine, connected
			const machine = str(field(data, 'machine'));
			return {
				title: L('#Notification_RemotePlay_Title', 'Steam Remote Play'),
				body: field(data, 'connected')
					? L('#Notification_RemoteClientConnected', '%1$s is available for streaming', machine)
					: L('#Notification_RemoteClientDisconnected', '%1$s is no longer available', machine),
			};
		}
		case 42: { // RemoteClientStartStream (Sp): machine, game_name
			return {
				title: L('#Notification_RemotePlay_Title', 'Steam Remote Play'),
				body: L(
					'#Notification_RemoteClientStartStream',
					'%1$s is launching %2$s',
					str(field(data, 'machine')),
					str(field(data, 'game_name')),
				),
			};
		}
		case 43: { // StreamingClientConnection (kA): hostname, machine, guest_id, connected
			const machine = str(field(data, 'machine')) || (Number(field(data, 'guest_id')) > 0 ? `Guest ${field(data, 'guest_id')}` : '');
			return {
				title: L('#Notification_RemotePlay_Title', 'Steam Remote Play'),
				body: field(data, 'connected')
					? L('#Notification_StreamingClientConnected', '%1$s — %2$s', str(field(data, 'hostname')), machine)
					: L('#Notification_StreamingClientDisconnected', 'Stopped streaming to %1$s', machine),
			};
		}
		case 45: { // PlaytimeWarning (YR): type, playtime_remaining (minutes)
			const mins = Number(field(data, 'playtime_remaining')) || 0;
			return {
				title: L('#Notification_FamilyGroup_PlaytimeWarning_Title', 'Families'),
				body:
					mins === 1
						? L('#Notification_FamilyGroup_PlaytimeWarning_Body', 'Your playtime limit is approaching. You have %1$s minute remaining.', mins)
						: L(
								'#Notification_FamilyGroup_PlaytimeWarning_Body_Plural',
								'Your playtime limit is approaching. You have %1$s minutes remaining.',
								mins,
							),
			};
		}
		case 50: { // GameRecordingError (y7): game_id, error_type (2=disk space)
			return Number(field(data, 'error_type')) === 2
				? {
						title: L('#Notification_GRE_Title', 'Game Recording'),
						body: L('#Notification_GRE_Body_DiskSpace', 'Recording stopped. Low disk space detected'),
					}
				: {
						title: L('#Notification_GRE_Title', 'Game Recording'),
						body: L('#Notification_GRE_Body', 'Recording has been stopped after encountering an error.'),
					};
		}
		case 55: // GameRecordingStart (w5): game_id
			return {
				title: L('#Notification_RecordingStarted_Title', 'Recording Started'),
				body: L('#Notification_RecordingStarted_Body', 'View in overlay'),
				image: appImgToken(Number(field(data, 'game_id'))),
			};
		case 56: // GameRecordingStop (QP): game_id, clip_id, duration_secs
			return {
				title: L('#Notification_RecordingStopped_Title', 'Recording Stopped'),
				body: `${L('#Notification_RecordingStopped_Body', 'View clip in Recordings')} (${fmtDuration(field(data, 'duration_secs'))})`,
				image: appImgToken(Number(field(data, 'game_id'))),
			};
		case 57: // GameRecordingUserMarker (JW): game_id
			return {
				title: L('#Notification_GRE_Title', 'Game Recording'),
				body: L('#Notification_GRUM_Body', 'User marker added'),
				image: appImgToken(Number(field(data, 'game_id'))),
			};
		case 58: // GameRecordingInstantClip (dp): game_id, clip_id, duration_secs
			return {
				title: L('#Notification_InstantClip_Title', 'Clip Saved'),
				body: `${L('#Notification_InstantClip_Body', 'View clip in Recordings')} (${fmtDuration(field(data, 'duration_secs'))})`,
				image: appImgToken(Number(field(data, 'game_id'))),
			};
		case 61: // HardwareUpdateAvailable (pI): etype (device name lookup unavailable)
			return {
				title: L('#HardwareUpdateNotification_Title', 'Firmware Update'),
				body: L('#HardwareUpdateNotification_Body', 'A firmware update is available.'),
			};
		case 62: { // ControllerLowBattery (Ih): controller_type, pct_remaining (0..1)
			const pct = Math.round((Number(field(data, 'pct_remaining')) || 0) * 100);
			return { title: L('#Notification_ControllerBatteryLow', 'Battery low - %1$s%', pct), body: '' };
		}
		case 63: { // ControllerConnected (IM): controller_index
			return {
				title: L('#Notification_ControllerConnected', 'Controller Connected'),
				body: controllerToken(field(data, 'controller_index')),
			};
		}
		case 64: { // ControllerDisconnected (Qh): controller_type, controller_name
			return {
				title: L('#Notification_ControllerDisconnected', 'Controller Disconnected'),
				body: str(field(data, 'controller_name')) || 'Controller',
			};
		}
		case 65: { // LoggedInAsUser (vF): shared proto fields unused by component (current user via hooks)
			const self = selfSteamId64();
			return {
				title: self
					? L('#Notification_LoggedInAsUser_Title', 'Logged in as %1$s', friendToken(self))
					: L('#Notification_LoggedInAsUser_Title', 'Logged in as user'),
				body: 'Press the button to switch',
				image: self ? avatarToken(self) : undefined,
			};
		}
		case 66: // RestartNeeded (FB): component uses fixed text
			return {
				title: L('#Notification_RestartNeeded_Title', 'Restart Required'),
				body: L('#Notification_RestartNeeded_Body', 'Steam must restart to apply the latest update'),
			};
		case 67: // RedeemFramePromo (v2): component uses fixed text
			return {
				title: L('#Notification_RedeemFramePromo_Title', 'Redeem Half-Life: Alyx'),
				body: L('#Notification_RedeemFramePromo_Body', 'Each Steam Frame comes with a free copy of Half-Life: Alyx.'),
			};
		default:
			return undefined;
	}
}

// Server notifications (eSource 2): keyed by ESteamNotificationType from
// item.notification_type; params are the raw body_data JSON keys (Steam's
// own parser conversions noted where they differ).
function extractServer(notif: any): Extracted | undefined {
	const item = notif?.data?.item;
	if (!item || typeof item !== 'object') return undefined;
	const type = Number(item.notification_type);
	const p = parseBodyData(item);
	const friend = (v: any) => friendToken(str(v));
	const avatar = (v: any) => avatarToken(str(v));
	const httpImage = (v: any): string | undefined => {
		const s = str(v);
		return /^https:\/\//i.test(s) ? s : undefined;
	};
	switch (type) {
		case 2: // Gift: gifter_account (steamid64)
			return {
				title: L('#Notification_GiftReceived_Title', 'Gift'),
				body: L('#Notification_GiftReceived_Body_Short', 'You received a gift from %1$s', friend(p.gifter_account)),
				image: avatar(p.gifter_account),
				actionUrl: 'https://steamcommunity.com/my/inventory/',
			};
		case 3: { // Comment: title, text, account_id, owner_steam_id, type, json_data{app_id,file_type,title}, brate_limited, bis_forum
			const text = str(p.text) || str(p.comment);
			const rateLimited = p.brate_limited === true || p.brate_limited === 1 || p.brate_limited === 'true' || p.brate_limited === '1';
			if (rateLimited) {
				return {
					title: L('#SteamNotifications_Comment', 'Comment'),
					body: p.bis_forum
						? L('#SteamNotifications_Comment_RateLimited_Forum', "Many new discussions in '%1$s'", text)
						: L('#SteamNotifications_Comment_RateLimited', 'Many new comments'),
				};
			}
			const title = str(p.title) || str(p.json_data?.title);
			const poster = p.account_id;
			return {
				title: title || (poster !== undefined && poster !== null && poster !== '' ? friendToken(poster) : L('#SteamNotifications_Comment', 'Comment')),
				body: text,
				image: poster !== undefined ? avatar(poster) : undefined,
			};
		}
		case 4: { // Inventory item: app_id, asset_id, context_id (item name needs inventory lookup)
			const appid = Number(p.app_id ?? p.appid);
			return {
				title: L('#Notification_ItemAnnouncement_TitleLong', 'New inventory item'),
				body: appid
					? L('#Notification_Item_Body_Short', 'You received an item for %1$s', appToken(appid))
					: L('#Notification_Item_Body_Generic', 'You received an item'),
				image: appid ? appImgToken(appid) : undefined,
				actionUrl: 'https://steamcommunity.com/my/inventory/',
			};
		}
		case 5: // Friend invitation: requestor_id (accountID), state
			return {
				title: L('#Notification_FriendInvite_Title', 'Friend Request'),
				body: L('#SteamNotifications_FriendInvite_Description', '%1$s sent you a friend request', friend(p.requestor_id)),
				image: avatar(p.requestor_id),
				actionUrl: 'https://steamcommunity.com/my/friends/pending',
			};
		case 6: // Major sale (server-provided title/body/image/link)
			return { title: str(p.title) || L('#SteamNotifications_MajorSale', 'Sale'), body: str(p.body), image: httpImage(p.image), actionUrl: httpImage(p.link) };
		case 8: { // Wishlist sale: appid, count, appids[]
			const count = Number(p.count ?? 1);
			const appid = Number(p.appid);
			const title = L('#SteamNotifications_Wishlist', 'Wishlist Sale');
			if (count <= 1) {
				return { title, body: L('#SteamNotifications_Wishlist_OnSale_Single_Short', '%1$s is on sale', appToken(appid)), image: appImgToken(appid), actionUrl: 'https://store.steampowered.com/wishlist/' };
			}
			if (count === 2) {
				return {
					title,
					body: L('#SteamNotifications_Wishlist_OnSale_PlusOne_Short', '%1$s and 1 other game are on sale!', appToken(appid)),
					image: appImgToken(appid),
					actionUrl: 'https://store.steampowered.com/wishlist/',
				};
			}
			return {
				title,
				body: L('#SteamNotifications_Wishlist_OnSale_PlusMany_Short', '%1$s and %2$s other games are on sale!', appToken(appid), count - 1),
				image: appImgToken(appid),
				actionUrl: 'https://store.steampowered.com/wishlist/',
			};
		}
		case 9: // Trade offer: sender (accountID)
			return {
				title: L('#SteamNotifications_TradeOffer_Title', 'Trade Offer'),
				body: L('#SteamNotifications_TradeOffer_Body_Short', 'You received a trade offer from %1$s', friend(p.sender)),
				image: avatar(p.sender),
				actionUrl: 'https://steamcommunity.com/my/tradeoffers/',
			};
		case 10: // Generic server-defined notification (display_name/title/body/image/link in params)
			if (!str(p.title) && !str(p.body) && !str(p.display_name)) return undefined;
			return {
				title: str(p.title) || str(p.display_name) || 'Steam',
				body: str(p.body),
				image: httpImage(p.image),
				actionUrl: httpImage(p.link),
			};
		case 11: // Help request reply: ticket
			return {
				title: L('#SteamNotification_HelpRequest_Title', 'New response to your help request'),
				body: p.ticket ? L('#SteamNotification_HelpRequest_Body', 'Ticket %1$s', p.ticket) : 'Steam Support',
				actionUrl: p.ticket ? `https://help.steampowered.com/wizard/HelpRequest/${p.ticket}` : undefined,
			};
		case 12: { // Async game turn: appid, state (1=new turn, 2=finished)
			const appid = Number(p.appid);
			const state = Number(p.state);
			const what =
				state === 1
					? L('#SteamNotification_AsyncGame_Action_Short', 'New turn waiting in %1$s', appToken(appid))
					: state === 2
						? L('#SteamNotification_AsyncGame_Done_Short', 'A game has finished in %1$s', appToken(appid))
						: 'Async game update';
			return {
				title: L('#SteamNotification_AsyncGame_Title', 'Game Session'),
				body: what,
				image: appid ? appImgToken(appid) : undefined,
				actionUrl: 'https://steamcommunity.com/my/gamenotifications/',
			};
		}
		case 14: // Moderator message: msgid
			return {
				title: L('#SteamNotification_ModeratorMessage_Title', "You've received a new community message"),
				body: '',
				actionUrl: p.msgid ? `https://steamcommunity.com/my/moderatemessages/${p.msgid}` : undefined,
			};
		case 15: // Parental feature request: steamid
			return {
				title: L('#SteamNotifications_ParentalFeatureRequestTitle', 'Family Request'),
				body: L('#SteamNotifications_ParentalFeatureRequestBody', '%1$s is requesting access to Steam features', friend(p.steamid)),
				image: avatar(p.steamid),
				actionUrl: 'https://store.steampowered.com/account/familymanagement?tab=requests',
			};
		case 16: // Family invite: inviter, familyid
			return {
				title: L('#SteamNotifications_FamilyInviteTitle', 'Family Invite'),
				body: L('#SteamNotifications_FamilyInviteBody', '%1$s sent you a family invite', friend(p.inviter)),
				image: avatar(p.inviter),
				actionUrl: p.familyid
					? `https://store.steampowered.com/account/familymanagement/join?invitation=${p.familyid}`
					: 'https://store.steampowered.com/account/familymanagement',
			};
		case 17: // Family purchase request: requestor_steamid
			return {
				title: L('#SteamNotifications_FamilyPurchaseRequestTitle', 'Family Purchase Request'),
				body: L('#SteamNotifications_FamilyPurchaseRequestBody', '%1$s is requesting a purchase', friend(p.requestor_steamid)),
				image: avatar(p.requestor_steamid),
				actionUrl: 'https://store.steampowered.com/account/familymanagement?tab=requests',
			};
		case 18: // Parental playtime request: steamid
			return {
				title: L('#SteamNotifications_ParentalPlaytimeRequestTitle', 'Family Request'),
				body: L('#SteamNotifications_ParentalPlaytimeRequestBody', '%1$s is requesting additional playtime', friend(p.steamid)),
				image: avatar(p.steamid),
				actionUrl: 'https://store.steampowered.com/account/familymanagement?tab=requests',
			};
		case 19: { // Family purchase response: responder_steamid, action (1=declined; other values show no toast in Steam)
			if (Number(p.action) !== 1) return undefined;
			return {
				title: L('#SteamNotifications_FamilyPurchaseRequestResponseDeclinedTitle', 'Purchase Declined'),
				body: L('#SteamNotifications_FamilyPurchaseRequestDeclinedBody', '%1$s has declined your purchase', friend(p.responder_steamid)),
				image: avatar(p.responder_steamid),
				actionUrl: 'https://store.steampowered.com/account/familymanagement?tab=requests',
			};
		}
		case 20: // Parental feature access response: steamid_approver, approved
			return p.approved
				? {
						title: L('#SteamNotifications_ParentalFeatureAccessResponseTitleApproved', 'Family Request Approved'),
						body: L('#SteamNotifications_ParentalFeatureAccessResponseBodyApproved', '%1$s approved your request for access to Steam features', friend(p.steamid_approver)),
						image: avatar(p.steamid_approver),
						actionUrl: 'https://store.steampowered.com/account/familymanagement?tab=requests',
					}
				: {
						title: L('#SteamNotifications_ParentalFeatureAccessResponseTitleDeclined', 'Family Request Declined'),
						body: L('#SteamNotifications_ParentalFeatureAccessResponseBodyDeclined', '%1$s declined your request for access to Steam features', friend(p.steamid_approver)),
						image: avatar(p.steamid_approver),
						actionUrl: 'https://store.steampowered.com/account/familymanagement?tab=requests',
					};
		case 21: // Parental playtime response: steamid_approver, approved
			return p.approved
				? {
						title: L('#SteamNotifications_ParentalPlaytimeResponseTitleApproved', 'Playtime Request Approved'),
						body: L('#SteamNotifications_ParentalPlaytimeResponseBodyApproved', '%1$s approved your request for additional playtime', friend(p.steamid_approver)),
						image: avatar(p.steamid_approver),
						actionUrl: 'https://store.steampowered.com/account/familymanagement?tab=requests',
					}
				: {
						title: L('#SteamNotifications_ParentalPlaytimeResponseTitleDeclined', 'Playtime Request Declined'),
						body: L('#SteamNotifications_ParentalPlaytimeResponseBodyDeclined', '%1$s declined your request for additional playtime', friend(p.steamid_approver)),
						image: avatar(p.steamid_approver),
						actionUrl: 'https://store.steampowered.com/account/familymanagement?tab=requests',
					};
		case 22: { // Requested game added: responder_steamid, package_id, bundle_id
			const pkgToken = p.package_id ? `{{pkg:${p.package_id}}}` : p.bundle_id ? `{{bundle:${p.bundle_id}}}` : '';
			return {
				title: L('#SteamNotifications_RequestedGameAddedTitle', 'Game added'),
				body: pkgToken
					? L('#SteamNotifications_RequestedGameAddedBody', 'You have received %1$s', pkgToken)
					: 'You have received a game',
				image: avatar(p.responder_steamid),
				actionUrl: p.package_id
					? `https://store.steampowered.com/sub/${p.package_id}/`
					: p.bundle_id
						? `https://store.steampowered.com/bundle/${p.bundle_id}/`
						: undefined,
			};
		}
		case 24: // Clip downloaded (remote play): clip_id, remote_client_id
			return {
				title: L('#Notification_ClipDownloaded_Title', 'Clip Downloaded'),
				body: L('#Notification_ClipDownloaded_Body', 'View in Recordings'),
			};
		case 28: // Playtest / limited launch invite: is_limited_launch, appid
			return {
				title: p.is_limited_launch
					? L('#Notification_LimitedLaunchInviteTitle', 'Limited Launch Invite')
					: L('#Notification_PlaytestInviteTitle', 'Playtest Invite'),
				body: p.is_limited_launch
					? L('#Notification_LimitedLaunchInviteBody', 'A friend has invited you to join a Limited Launch release!')
					: L('#Notification_PlaytestInviteBody', 'A friend has invited you to join a Steam Playtest!'),
				image: appImgToken(Number(p.appid)),
				actionUrl: p.appid ? `https://store.steampowered.com/account/gatedaccess?appid=${p.appid}` : undefined,
			};
		case 29: // Trade reversal (trade protection)
			return {
				title: L('#SteamNotifications_TradeReversal_Title', 'Trade Protection'),
				body: L('#SteamNotifications_TradeReversal_Body', 'A trade was reversed'),
				actionUrl: 'https://steamcommunity.com/my/tradehistory/',
			};
		case 30: { // Reported content action: status 1..6
			const statusKeys: Record<number, [string, string]> = {
				1: ['#Notification_ReportedContentAction_Received', 'Your content report has been received.'],
				2: ['#Notification_ReportedContentAction_Sanctioned', 'Your content report has been reviewed.'],
				3: ['#Notification_ReportedContentAction_Acquitted', 'Your content report has been reviewed.'],
				4: ['#Notification_ReportedContentAction_DisputeReceived', 'Your dispute of a moderation decision has been received.'],
				5: ['#Notification_ReportedContentAction_DisputeSanctioned', 'Your dispute of a moderation decision has been reviewed.'],
				6: ['#Notification_ReportedContentAction_DisputeAcquitted', 'Your dispute of a moderation decision has been reviewed.'],
			};
			const entry = statusKeys[Number(p.status)];
			if (!entry) return undefined;
			const composite = p.reported_content_id || `${p.subject_type ?? 0}-${p.subject_group_id ?? '0'}-${p.subject_id ?? '0'}`;
			return {
				title: 'Content Report',
				body: L(entry[0], entry[1]),
				actionUrl: `https://steamcommunity.com/my/reportedcontent/${composite}`,
			};
		}
		default:
			// 0, 1, 7: reserved/placeholder types (no rollup/toast in Steam).
			// 23 (peer content upload): feed-only in Steam, no toast component.
			return undefined;
	}
}


function summarizePayload(settings: any, notif: any, change: any): string {
	try {
		const data = notif?.data;
		let desc = '';
		if (data && typeof data === 'object') {
			if (data.item && typeof data.item === 'object') {
				// Server notification (eSource 2): templated item.
				desc = `server type=${data.item.notification_type} body_data=${String(data.item.body_data ?? '').slice(0, 200)}`;
			} else if (typeof data.title === 'string') {
				desc = `title=${JSON.stringify(data.title)} body=${JSON.stringify(data.body ?? '')} millennium=${String(data.millennium === true || notif.millennium === true)}`;
			} else {
				// Client notification (eSource 1): protobuf with accessors.
				const keys = Object.keys(data).slice(0, 12).join(',');
				desc = `proto keys=[${keys}]`;
				for (const getter of ['steamid', 'appid', 'achieved', 'tag', 'name']) {
					try {
						const fn = (data as any)[getter];
						if (typeof fn === 'function') desc += ` ${getter}()=${String(fn.call(data))}`;
					} catch {
						/* ignore */
					}
				}
			}
		}
		return `change=${String(change)} eType=${String(notif?.eType)} eSource=${String(notif?.eSource)} id=${notifId(notif)} showToast=${String(settings?.showToast)} hasFnTray=${typeof settings?.fnTray === 'function'} ${desc}`;
	} catch (e) {
		return `summarize failed: ${errText(e)}`;
	}
}

// --- forwarding ------------------------------------------------------------

async function forwardNative(title: string, body: string, via: string, id?: string, image?: string, urgency?: string, actionUrl?: string): Promise<boolean> {
	const cleanTitle = title.replace(/\s+/g, ' ').trim();
	const cleanBody = body.replace(/\s+/g, ' ').trim();
	if (!cleanTitle) return false;
	const key = id || `${cleanTitle}\n${cleanBody}`;
	if (forwarded.has(key)) {
		log('dedupe skip', via, JSON.stringify(cleanTitle));
		return false;
	}
	forwarded.set(key, { title: cleanTitle, body: cleanBody, via });
	if (forwarded.size > 1000) {
		const oldest = forwarded.keys().next().value;
		if (oldest !== undefined) forwarded.delete(oldest);
	}
	// Transport: local helper daemon (127.0.0.1) -> notify-send. (The
	// Millennium backend RPC proved unreliable here; see docs/design.md.)
	try {
		const resp = await fetch('http://127.0.0.1:18099/notify', {
			method: 'POST',
			headers: { 'Content-Type': 'text/plain', 'X-SNN': '1' },
			body: JSON.stringify({ title: cleanTitle, body: cleanBody, ...(image ? { image } : {}), ...(urgency ? { urgency } : {}), ...(actionUrl ? { actionUrl } : {}) }),
		});
		if (!resp.ok) throw new Error(`helper status ${resp.status}`);
		helperHealth = 'up';
		log('forwarded via', via, 'helper ok', JSON.stringify(cleanTitle), JSON.stringify(cleanBody));
		return true;
	} catch (e) {
		helperHealth = 'down';
		log('helper forward failed', via, errText(e));
		return false;
	}
}

// Cross-realm dedupe: Steam replays server notifications in every window
// realm, and each realm has its own JS state. localStorage is shared across
// realms (same profile/origin), so claim the notification id there before
// forwarding. The settle-and-recheck pattern resolves simultaneous claims.
const FORWARD_CLAIM_TTL_MS = 24 * 3600 * 1000;
let lastClaimSweep = 0;
// Claim keys are written per notification id and only ever removed on a
// failed forward otherwise; without a sweep they accumulate in localStorage
// forever. Expired keys are pruned at most once an hour per realm (removing
// the same key from several realms is harmless).
function sweepForwardClaims() {
	const now = Date.now();
	if (now - lastClaimSweep < 3600 * 1000) return;
	lastClaimSweep = now;
	try {
		const stale: string[] = [];
		for (let i = 0; i < window.localStorage.length; i++) {
			const key = window.localStorage.key(i);
			if (!key?.startsWith('__snn_fwd_')) continue;
			const ts = Number(window.localStorage.getItem(key)?.split(':')[1] ?? 0);
			if (!ts || now - ts > FORWARD_CLAIM_TTL_MS) stale.push(key);
		}
		for (const key of stale) window.localStorage.removeItem(key);
	} catch {
		/* storage unavailable: nothing to sweep */
	}
}

async function claimForward(id: string): Promise<boolean> {
	sweepForwardClaims();
	try {
		const key = `__snn_fwd_${id}`;
		const now = Date.now();
		const prev = window.localStorage.getItem(key);
		if (prev) {
			const ts = Number(prev.split(':')[1] ?? 0);
			if (now - ts < FORWARD_CLAIM_TTL_MS) return false;
		}
		const token = `${Math.random().toString(36).slice(2)}:${now}`;
		window.localStorage.setItem(key, token);
		await new Promise((r) => window.setTimeout(r, 60));
		return window.localStorage.getItem(key) === token;
	} catch {
		return true; // storage unavailable: fall back to per-realm dedupe
	}
}

function releaseForwardClaim(id: string) {
	try {
		window.localStorage.removeItem(`__snn_fwd_${id}`);
	} catch {
		/* ignore */
	}
}

// --- ProcessNotification hook ----------------------------------------------
// Called from served-JS patch injected at the top of
// NotificationStore.ProcessNotification (see backend/main.lua). The method
// itself is a MobX bound action and cannot be wrapped at runtime.

function onPayload(settings: any, notif: any, change: any): boolean {
	// change enum: New=0, Update=1, Remove=2 (Steam internal). Only New is forwarded.
	if (change !== 0 && change !== '0') return false;

	const id = notifId(notif);
	const millennium = extractMillennium(notif);
	if (millennium && !state.forwardMillenniumPayload) return false;
	const extracted = millennium ?? (Number(notif?.eSource) === 2 ? extractServer(notif) : extractClient(notif));
	if (extracted && (settings as any)?.bCritical) extracted.urgency = 'critical';
	if (!extracted) {
		log('unhandled payload (toast left in-client)', summarizePayload(settings, notif, change));
		return false;
	}

	void (async () => {
		// Finalize and claim concurrently: the claim's settle delay overlaps
		// name resolution instead of adding to it.
		const [final, claimed] = await Promise.all([
			finalizeText(extracted),
			id ? claimForward(id) : Promise.resolve(true),
		]);
		if (id && !claimed) {
			log('cross-realm dedupe skip', id);
			return;
		}
		const ok = await forwardNative(final.title, final.body, 'payload', id || undefined, final.image, final.urgency, final.actionUrl);
		if (!ok && id) releaseForwardClaim(id);
	})();

	return state.suppressInClient && helperConsideredUp();
}

/** @ffi */
export const onProcessNotification = (settings: any, notif: any, change: any): boolean => {
	try {
		return onPayload(settings, notif, change);
	} catch (e) {
		log('onPayload error', errText(e));
		return false;
	}
};

// --- boot -------------------------------------------------------------------

	// --- per-type notification tests -------------------------------------------
	// Fires one synthetic notification per handled type through the real
	// hook, so each pops up natively on this machine for visual checking.
	// Trigger via the plugin settings page button or
	// `window.__SNN__.runTypeTests()` in Steam DevTools.
	let typeTestToken = 0;

	async function runTypeTests() {
		const myToken = ++typeTestToken;
		await probeHelper();
		if (!helperConsideredUp()) {
			// Without suppression the hook returns false and Steam renders
			// its own toast components against these synthetic plain-object
			// payloads (which lack the protobuf accessors real notifications
			// carry); they throw into Millennium's error boundary and error
			// out the UI.
			log('typeTests: helper daemon unreachable; fix it before running tests');
			return;
		}
		const store: any = (window as any).NotificationStore;
		if (!store?.ProcessNotification) {
			log('typeTests: no NotificationStore.ProcessNotification');
			return;
		}
		const selfId = selfSteamId64() ?? '76561197960265728';
		const selfAcct = accountIdOf(selfId) ?? 0;
		const appHeader = 'https://cdn.cloudflare.steamstatic.com/steam/apps/570/header.jpg';
		let seq = 0;
		const nextId = () => (Date.now() + seq++ * 104729) % 2147483647;
		const mkSettings = (extra: any = {}) => ({
			showToast: true,
			playSound: false,
			eFeature: 0,
			toastDurationMS: 5000,
			// No tray insertion: Steam's tray components render whatever is
			// inserted and throw on synthetic payloads lacking real protobuf
			// accessors / registered type data, erroring out the UI. The
			// tests only need the hook's native forward, not tray entries.
			fnTray: (_g: any, _tray: any[]) => {},
			...extra,
		});
		const client = (eType: number, data: any, extra: any = {}) => ({
			settings: mkSettings(extra),
			notif: {
				notificationID: nextId(),
				rtCreated: Date.now(),
				eType,
				eSource: 1,
				nToastDurationMS: 5000,
				data,
			},
		});
		const server = (serverType: number, clientType: number, bodyData: any, extra: any = {}) => ({
			settings: mkSettings(extra),
			notif: {
				notificationID: nextId(),
				rtCreated: Date.now(),
				eType: clientType,
				eSource: 2,
				nToastDurationMS: 5000,
				data: {
					item: {
						notification_id: String(nextId()),
						notification_type: serverType,
						body_data: JSON.stringify(bodyData),
						timestamp: Math.floor(Date.now() / 1000),
					},
					type: clientType,
					timestamp: Math.floor(Date.now() / 1000),
					rgunread: [] as string[],
				},
			},
		});

		const cases: Array<{ label: string; settings: any; notif: any }> = [
			{ label: 'DownloadComplete', ...client(1, { appid: 570, dlc_appid: 0, remote_client_name: '' }) },
			{ label: 'DownloadCompleteRemote', ...client(1, { appid: 570, dlc_appid: 0, remote_client_name: 'Living Room PC' }) },
			{ label: 'FriendInGame', ...client(3, { steamid: selfId, game_name: 'Dota 2 (test)' }) },
			{ label: 'FriendOnline', ...client(4, { steamid: selfId }) },
			{
				label: 'Achievement',
				...client(5, {
					achievement_id: 'test_ach',
					appid: 570,
					name: 'Test Achievement',
					description: 'Synthetic achievement for type tests',
					image_url: appHeader,
					achieved: true,
					rtime_unlocked: 0,
				}),
			},
			{ label: 'LowBattery', ...client(6, { pct_remaining: 0.08 }) },
			{ label: 'SystemUpdateAvailable', ...client(7, { type: 1 }) },
			{ label: 'SystemUpdateRestart', ...client(7, { type: 2 }) },
			{ label: 'FriendMessage', ...client(8, { steamid: selfId, title: 'x', body: 'Synthetic friend message (type test)' }) },
			{
				label: 'GroupChatMessage',
				...client(9, { steamid_sender: selfId, title: 'Test Group', body: 'Synthetic group message (type test)', chat_group_id: '1', chat_id: '1' }),
			},
			{ label: 'FriendInviteRollup', ...client(10, { new_invite_count: 3 }) },
			{ label: 'FamilySharingStop', ...client(12, { accountid_owner: selfAcct, seconds_remaining: 600, appid: 570 }) },
			{ label: 'Screenshot', ...client(14, { screenshot_handle: 'test', description: 'Synthetic screenshot (type test)', local_url: appHeader }) },
			{ label: 'CloudSyncFailure', ...client(15, { appid: 570 }) },
			{ label: 'CloudSyncConflict', ...client(16, { appid: 570 }) },
			{ label: 'IncomingVoiceChat', ...client(17, { steamid: selfId }) },
			{ label: 'SteamDeckRewards', ...client(18, {}) },
			{ label: 'HardwareSurvey', ...client(21, { folder_index: 0 }) },
			{ label: 'LowDiskSpace', ...client(22, { folder_index: 0 }) },
			{ label: 'BatteryTemperatureLow', ...client(23, { temperature: -5, notification_type: 'low' }) },
			{ label: 'BatteryTemperatureNormal', ...client(23, { temperature: 30, notification_type: 'normal' }) },
			{ label: 'DockFirmware', ...client(24, { appid: 570, peer_name: 'Dock' }) },
			{ label: 'ControllerGuide', ...client(26, { controller_index: 0 }) },
			{ label: 'OverlaySplash', ...client(33, { broadcast_permission: 1 }) },
			{ label: 'BroadcastAvailable', ...client(34, { broadcast_permission: 1 }) },
			{ label: 'TimedTrial', ...client(35, { appid: 570, icon: '', offline: false, allowed_seconds: 1800, played_seconds: 600 }) },
			{ label: 'LoginRefresh', ...client(36, { controller_index: 0, action_set_name: '' }) },
			{ label: 'TimerExpired', ...client(38, { controller_index: 0, action_set_name: '' }) },
			{ label: 'ActionSetChanged', ...client(40, { controller_index: 0, action_set_name: 'Test Action Set' }) },
			{ label: 'RemoteClientConnected', ...client(41, { machine: 'Living Room PC', connected: true }) },
			{ label: 'RemoteClientStartStream', ...client(42, { machine: 'Living Room PC', game_name: 'Dota 2' }) },
			{ label: 'StreamingConnected', ...client(43, { hostname: 'Deck', machine: 'TV', guest_id: 0, connected: true }) },
			{ label: 'PlaytimeWarning', ...client(45, { type: 1, playtime_remaining: 15 }) },
			{ label: 'RecordingError', ...client(50, { game_id: 570, error_type: 1 }) },
			{ label: 'RecordingStarted', ...client(55, { game_id: 570 }) },
			{ label: 'RecordingStopped', ...client(56, { game_id: 570, clip_id: '1', duration_secs: 125 }) },
			{ label: 'RecordingUserMarker', ...client(57, { game_id: 570 }) },
			{ label: 'InstantClip', ...client(58, { game_id: 570, clip_id: '1', duration_secs: 30 }) },
			{ label: 'HardwareUpdate', ...client(61, { etype: 1 }) },
			{ label: 'ControllerLowBattery', ...client(62, { controller_type: 1, pct_remaining: 0.12 }) },
			{ label: 'ControllerConnected', ...client(63, { controller_index: 0 }) },
			{ label: 'ControllerDisconnected', ...client(64, { controller_type: 1, controller_name: 'Test Controller' }) },
			{ label: 'LoggedInAsUser', ...client(65, {}) },
			{ label: 'RestartNeeded', ...client(66, {}) },
			{ label: 'FramePromo', ...client(67, {}) },
			{ label: 'srvGift', ...server(2, 19, { gifter_account: selfId }) },
			{
				label: 'srvComment',
				...server(3, 27, {
					title: 'Test comment',
					text: 'Synthetic comment body (type test)',
					account_id: selfAcct,
					owner_steam_id: selfId,
					type: 1,
				}),
			},
			{ label: 'srvInventoryItem', ...server(4, 20, { app_id: 570, asset_id: '1', context_id: '6' }) },
			{ label: 'srvFriendInvite', ...server(5, 2, { requestor_id: selfAcct, state: 1 }) },
			{
				label: 'srvMajorSale',
				...server(6, 37, {
					title: 'Test Sale',
					body: 'Big discounts this weekend (synthetic)',
					image: appHeader,
					link: 'https://store.steampowered.com/sale/test',
				}),
			},
			{ label: 'srvWishlistSale', ...server(8, 28, { appid: 570, count: 1, appids: [570] }) },
			{ label: 'srvTradeOffer', ...server(9, 29, { sender: selfAcct }) },
			{
				label: 'srvGeneric',
				...server(10, 31, {
					display_name: 'Test Sender',
					title: 'Generic test',
					body: 'Server-defined generic notification (synthetic)',
					image: appHeader,
					link: 'https://example.com/',
				}),
			},
			{ label: 'srvHelpRequest', ...server(11, 32, { ticket: 12345 }) },
			{ label: 'srvAsyncTurn', ...server(12, 30, { appid: 570, state: 1 }) },
			{ label: 'srvAsyncDone', ...server(12, 30, { appid: 570, state: 2 }) },
			{ label: 'srvModeratorMessage', ...server(14, 39, { msgid: 999 }) },
			{ label: 'srvParentalFeatureRequest', ...server(15, 48, { steamid: selfId }) },
			{ label: 'srvFamilyInvite', ...server(16, 44, { inviter: selfId, familyid: 123 }) },
			{ label: 'srvFamilyPurchaseRequest', ...server(17, 46, { requestor_steamid: selfId }) },
			{ label: 'srvParentalPlaytimeRequest', ...server(18, 49, { steamid: selfId }) },
			{ label: 'srvPurchaseDeclined', ...server(19, 47, { responder_steamid: selfId, action: 1 }) },
			{ label: 'srvFeatureApproved', ...server(20, 51, { steamid_approver: selfId, approved: true }) },
			{ label: 'srvPlaytimeDeclined', ...server(21, 52, { steamid_approver: selfId, approved: false }) },
			{ label: 'srvRequestedGame', ...server(22, 53, { responder_steamid: selfId, package_id: 788, bundle_id: 0 }) },
			{ label: 'srvClipDownloaded', ...server(24, 54, { clip_id: '0', remote_client_id: '123' }) },
			{ label: 'srvPlaytestInvite', ...server(28, 59, { is_limited_launch: false, appid: 408500 }) },
			{ label: 'srvTradeReversal', ...server(29, 60, {}) },
			{ label: 'srvReportedContent', ...server(30, 30, { status: 2, reported_content_id: 'test-1', subject_type: 1, subject_group_id: '2', subject_id: '3' }) },
		];

		log(`typeTests: firing ${cases.length} synthetic notifications`);
		for (const c of cases) {
			if (myToken !== typeTestToken) {
				log('typeTests: cancelled');
				return;
			}
			try {
				store.ProcessNotification(c.settings, c.notif, 0);
				log('typeTests: sent', c.label);
			} catch (e) {
				log('typeTests: failed', c.label, errText(e));
			}
			await new Promise((r) => window.setTimeout(r, 1100));
		}
		log('typeTests: done');
	}

function boot() {
	void probeHelper();
	// Re-probe periodically so a helper that dies (or comes back) mid-session
	// flips the suppression gate without waiting for the next notification
	// to fail; otherwise the first notification after a helper death is
	// suppressed on stale optimism and lost.
	window.setInterval(() => void probeHelper(), 30000);
	sweepForwardClaims();
	log(
		'frontend loaded',
		`href=${window.location.href}`,
		`title=${document.title}`,
		`hasNotificationStore=${typeof (window as any).NotificationStore}`,
	);



	// Manual test hooks (Steam DevTools console).
	(window as any).__SNN__ = {
		state,
		forwarded,
		testNative: (title = 'Steam (test)', body = 'Native notification works.', image?: string, urgency?: string, actionUrl?: string) =>
			forwardNative(title, body, 'manual', undefined, image, urgency, actionUrl),
		runTypeTests,
		cancelTypeTests: () => {
			typeTestToken++;
		},
		testMillenniumToast: (title = 'Millennium test', body = 'This toast should forward natively.') => {
			const store: any = (window as any).NotificationStore;
			if (!store?.ProcessNotification) {
				log('testMillenniumToast: no NotificationStore.ProcessNotification');
				return;
			}
			const group = {
				nNotificationID: 990_000 + Math.floor(Math.random() * 1000),
				bNewIndicator: true,
				rtCreated: Date.now(),
				eType: 12,
				eSource: 1,
				nToastDurationMS: 5000,
				data: { title, body, millennium: true },
				millennium: true,
			};
			const settings = {
				showToast: true,
				sound: 6,
				playSound: true,
				eFeature: 0,
				toastDurationMS: 5000,
				// No tray insertion (see runTypeTests): synthetic payloads
				// throw in Steam's tray components.
				fnTray: (_g: any, _tray: any[]) => {},
			};
			store.ProcessNotification(settings, group, 0);
			log('testMillenniumToast sent', group.nNotificationID);
		},
	};

}

// --- settings UI -------------------------------------------------------------

function SettingsContent() {
	const [, setTick] = useState(0);
	const refresh = () => setTick((t) => t + 1);
	const row = (label: string, value: string, onClick?: () => void) => (
		<Field label={label} description={value} onClick={onClick} />
	);
	return (
		<div>
			{row('Forward Millennium toasts from payload', state.forwardMillenniumPayload ? 'on' : 'off', () => {
				state.forwardMillenniumPayload = !state.forwardMillenniumPayload;
				savePersistedState();
				refresh();
			})}
			{row('Suppress in-client toast (keep feed/sound)', state.suppressInClient ? 'on' : 'off', () => {
				state.suppressInClient = !state.suppressInClient;
				savePersistedState();
				refresh();
			})}
			{row('Send test native notification', 'click to forward via helper daemon', () => {
				void forwardNative('Steam Native Notifications', 'Test from settings page.', 'settings');
			})}
			{row('Send test Millennium toast', 'click to raise a Millennium-style toast', () => {
				(window as any).__SNN__?.testMillenniumToast?.();
			})}
			{row('Run per-type tests', 'click: fires one synthetic notification per type', () => {
				void runTypeTests();
			})}
		</div>
	);
}

export default definePlugin(() => {
	boot();
	return {
		title: 'Steam Native Notifications',
		icon: <div style={{ fontWeight: 'bold' }}>SNN</div>,
		content: <SettingsContent />,
	};
});
