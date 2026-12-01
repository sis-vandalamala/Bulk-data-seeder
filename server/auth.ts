import { postJson, postJsonFailFast, getJson } from '../src/utils/api';

// Facility entityType values returned by GET /api/enterprise/facility/{id}
export const ENTITY_TYPE_ANESTHESIA_BILLING = 2;

export type UserOrganization = { id: number; name: string; entityType?: number; entityTypeLabel: string };

export function entityTypeLabel(entityType?: number) {
	if (entityType === ENTITY_TYPE_ANESTHESIA_BILLING) return 'Anesthesia Billing';
	if (entityType === 1) return 'Clinical';
	return entityType === undefined ? 'Unknown' : `Entity type ${entityType}`;
}

// Organizations the user can log in to (same list as the SIS "Select Login Location" dialog).
// GET User/UserOrgMap returns a tree rooted at the Enterprise; the enterprise root itself is not a login location.
export async function getUserOrganizations(apiUrl: string, token: string, logFn?: (entry: import('../src/utils/api').ApiLogEntry) => void): Promise<UserOrganization[]> {
	const base = resolveBase(apiUrl);
	const tree = await getJson(`${base}/api/User/UserOrgMap`, 30000, { token, Accept: 'application/json' }, logFn);
	const out: UserOrganization[] = [];
	const seen = new Set<number>();
	const walk = (node: any, depth: number) => {
		if (!node || typeof node !== 'object') return;
		const id = Number(node.organizationId);
		if (depth > 0 && id > 0 && !seen.has(id)) {
			seen.add(id);
			const et = typeof node.entityType === 'number' ? node.entityType : undefined;
			out.push({ id, name: String(node.name || `Org ${id}`).trim(), entityType: et, entityTypeLabel: entityTypeLabel(et) });
		}
		(Array.isArray(node.childOrgs) ? node.childOrgs : []).forEach((c: any) => walk(c, depth + 1));
	};
	(Array.isArray(tree) ? tree : [tree]).forEach((n: any) => walk(n, 0));
	out.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
	return out;
}

// Re-bind the existing session to another organization (SIS "Change Login Location")
export async function setSessionOrganization(apiUrl: string, token: string, orgId: number, logFn?: (entry: import('../src/utils/api').ApiLogEntry) => void) {
	const base = resolveBase(apiUrl);
	return postJson(`${base}/api/UserSession/UserSessionOrg/${orgId}`, {}, 30000, { token }, logFn);
}

function resolveBase(url: string) {
	if (!url) return url;
	return String(url).replace(/\/$/, '');
}

export async function loginUser(apiUrl: string | undefined, username: string, password: string, facility?: number, logFn?: (entry: import('../src/utils/api').ApiLogEntry) => void, orgTypeOverride?: string) {
	if (!apiUrl) return { ok: false, error: 'no apiUrl provided' };
	try {
		const base = resolveBase(apiUrl);
		const loginUrl = `${base}/api/Login/LoginUser`;
		const body = { userName: username, password };
		const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
		const data = await postJsonFailFast(loginUrl, body, 30000, headers, logFn);
		// extract token from common shapes
		let token: string | undefined = undefined;
		if (!data) token = undefined;
		else if (typeof data === 'string') {
			try { const parsed = JSON.parse(data); token = parsed && (parsed.token || parsed.access_token || parsed.accessToken); } catch { token = data; }
		} else if (typeof data === 'object') {
			token = data.token || data.access_token || data.accessToken || data;
			if (typeof token === 'object') token = undefined;
		}

		if (!token) {
			// fallback: maybe API placed token in a property deep inside
			if (data && data.result && (data.result.token || data.result.access_token)) token = data.result.token || data.result.access_token;
		}

		if (!token) return { ok: false, error: 'login failed or token not found', data };

		// call UserSessionOrg to bind session to the org/facility
		const orgId = facility && Number(facility) ? Number(facility) : undefined;
		let sessionInfo: any = undefined;
		if (orgId) {
			try {
				const sessUrl = `${base}/api/UserSession/UserSessionOrg/${orgId}`;
				sessionInfo = await postJson(sessUrl, {}, 30000, { token }, logFn);
			} catch (e: any) {
				// non-fatal: return login token but include session error
				return { ok: true, token, orgId, sessionError: e && e.message ? e.message : String(e), isAnesthesiaBilling: false };
			}
		}

		// Organizations the user can switch to; also gives the org name and its entity type
		let organizations: UserOrganization[] = [];
		try { organizations = await getUserOrganizations(base, token as string); } catch (e) { organizations = []; }
		const currentOrg = orgId ? organizations.find((o) => o.id === orgId) : undefined;

		// Detect organization type: explicit override -> org map entity type -> enterprise facility API -> external facilities probe.
		// Detection calls are not logged: the enterprise API returns 403 ("Session not connected to Enterprise")
		// for facility-level sessions, which is expected and handled by the fallback.
		let entityType: number | undefined = undefined;
		let isAnesthesiaBilling = false;
		let orgTypeSource: 'override' | 'org-map' | 'enterprise-api' | 'external-facilities' | 'default' = 'default';
		const ov = String(orgTypeOverride || '').toLowerCase();
		if (ov === 'anesthesia' || ov === 'clinical') {
			isAnesthesiaBilling = ov === 'anesthesia';
			entityType = isAnesthesiaBilling ? ENTITY_TYPE_ANESTHESIA_BILLING : 1;
			orgTypeSource = 'override';
		} else if (currentOrg && typeof currentOrg.entityType === 'number') {
			entityType = currentOrg.entityType;
			isAnesthesiaBilling = entityType === ENTITY_TYPE_ANESTHESIA_BILLING;
			orgTypeSource = 'org-map';
		} else if (orgId) {
			const headers = { token, Accept: 'application/json' };
			try {
				const fac = await getJson(`${base}/api/enterprise/facility/${orgId}`, 10000, headers);
				if (fac && typeof fac.entityType === 'number') {
					entityType = fac.entityType;
					isAnesthesiaBilling = entityType === ENTITY_TYPE_ANESTHESIA_BILLING;
					orgTypeSource = 'enterprise-api';
				}
			} catch { /* fall through to probe */ }
			if (orgTypeSource === 'default') {
				try {
					const ef = await getJson(`${base}/api/AnesthesiaBillingConfiguration/Get/ExternalFacilities/List/${orgId}/false`, 10000, headers);
					if (Array.isArray(ef) && ef.some((f: any) => f && typeof f.extOrganizationId === 'number')) {
						isAnesthesiaBilling = true;
						entityType = ENTITY_TYPE_ANESTHESIA_BILLING;
						orgTypeSource = 'external-facilities';
					}
				} catch { /* treat as clinical */ }
			}
		}

		return { ok: true, token, orgId, orgName: currentOrg ? currentOrg.name : undefined, sessionInfo, entityType, isAnesthesiaBilling, orgTypeSource, organizations };
	} catch (err: any) {
		const msg = err && err.message ? err.message : String(err);
		return { ok: false, error: msg };
	}
}

export async function logoutUser(_token?: string) {
	return { ok: true };
}
