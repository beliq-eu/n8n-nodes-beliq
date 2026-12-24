import { beforeAll, describe, expect, it } from 'vitest';
import { buildRequest, readGenerateEnvelope, type BeliqRequest } from '../nodes/Beliq/GenericFunctions';

// Live smoke test against the real beliq API. It DOES consume one quota unit
// per call, so it is opt-in: set BELIQ_API_KEY (and optionally BELIQ_BASE_URL)
// to run it, otherwise the whole block is skipped.
const apiKey = process.env.BELIQ_API_KEY;
const baseUrl = (process.env.BELIQ_BASE_URL ?? 'https://api.beliq.eu').replace(/\/+$/, '');
const run = apiKey ? describe : describe.skip;

// Live Schematron validation runs past vitest's 5s default: the validate call
// measured 5004ms against the deployed engine, and convert 4445ms.
const LIVE_CALL_TIMEOUT_MS = 30_000;

// The API rate-limits per organisation over a one-minute window, and every
// beliq-eu repo's live suite bills the same organisation, so a burst of merges
// across them can answer a call with 429 RATE_LIMITED (it did on 2026-09-19).
// Waiting out Retry-After, which the API always sends and never above the
// window, clears it, so one retry is enough.
const RATE_LIMIT_RETRIES = 1;
const RATE_LIMIT_WINDOW_MS = 60_000;
const LIVE_TEST_TIMEOUT_MS = (RATE_LIMIT_RETRIES + 1) * LIVE_CALL_TIMEOUT_MS + RATE_LIMIT_RETRIES * RATE_LIMIT_WINDOW_MS;

// A spent monthly quota means the contract could not be checked, not that it is
// broken. Failing on it would block every merge for the rest of the month, so
// it joins the same "could not run" arm as a missing key: the suite stops and
// says so, loudly enough to show on the run summary.
let quotaExhausted = false;

function isQuotaExhausted(status: number, bytes: Buffer): boolean {
	return status === 429 && bytes.toString('utf8').includes('QUOTA_EXCEEDED');
}

function isRateLimited(status: number, bytes: Buffer): boolean {
	return status === 429 && bytes.toString('utf8').includes('RATE_LIMITED');
}

function retryAfterMs(headers: Headers): number {
	const seconds = Number(headers.get('retry-after'));
	return Number.isFinite(seconds) && seconds > 0
		? Math.min(seconds * 1000, RATE_LIMIT_WINDOW_MS)
		: RATE_LIMIT_WINDOW_MS;
}

async function send(req: BeliqRequest): Promise<{ status: number; headers: Headers; bytes: Buffer }> {
	const qs = req.query
		? '?' +
			new URLSearchParams(
				Object.entries(req.query)
					.filter(([, v]) => v !== undefined && v !== '')
					.map(([k, v]) => [k, String(v)]),
			).toString()
		: '';
	const body =
		req.jsonBody !== undefined ? JSON.stringify(req.jsonBody) : (req.rawBody as Buffer | undefined);
	for (let attempt = 0; ; attempt++) {
		const res = await fetch(`${baseUrl}${req.endpoint}${qs}`, {
			method: req.method,
			headers: {
				Authorization: `Bearer ${apiKey}`,
				'Content-Type': req.contentType,
				...(req.accept ? { Accept: req.accept } : {}),
			},
			body: body as BodyInit | undefined,
		});
		const bytes = Buffer.from(await res.arrayBuffer());
		if (attempt < RATE_LIMIT_RETRIES && isRateLimited(res.status, bytes)) {
			const waitMs = retryAfterMs(res.headers);
			console.warn(`${req.endpoint} was rate limited; retrying in ${waitMs}ms`);
			await new Promise((resolve) => setTimeout(resolve, waitMs));
			continue;
		}
		return { status: res.status, headers: res.headers, bytes };
	}
}

run('beliq live API', () => {
	let xrechnungXml: Buffer;

	beforeAll(async () => {
		const res = await send(
			buildRequest({
				operation: 'generate',
				standard: 'xrechnung',
				output: 'xml',
				verify: true,
				invoice: {
					number: 'IT-2026-001',
					issueDate: '2026-01-15',
					dueDate: '2026-02-14',
					currencyCode: 'EUR',
					buyerReference: 'LEITWEG-01',
					seller: {
						name: 'Seller GmbH',
						vatId: 'DE123456789',
						contactName: 'Anna Muster',
						email: 'billing@seller.example',
						phone: '+49 30 1234567',
						address: { street: 'Hauptstrasse 1', city: 'Berlin', postalCode: '10115', countryCode: 'DE' },
					},
					buyer: {
						name: 'Buyer GmbH',
						vatId: 'DE987654321',
						email: 'ap@buyer.example',
						address: { street: 'Marktplatz 2', city: 'Munich', postalCode: '80331', countryCode: 'DE' },
					},
					lines: [
						{ description: 'Consulting', quantity: 10, unitCode: 'HUR', unitPrice: 100, lineTotal: 1000, vatRate: 19, vatCategoryCode: 'S' },
					],
					taxSummary: [{ vatCategoryCode: 'S', vatRate: 19, taxableAmount: 1000, taxAmount: 190 }],
					paymentMeans: { typeCode: '58', iban: 'DE89370400440532013000' },
					totalNetAmount: 1000,
					totalTaxAmount: 190,
					totalGrossAmount: 1190,
				},
			}),
		);
		if (isQuotaExhausted(res.status, res.bytes)) {
			quotaExhausted = true;
			console.warn(
				'::warning::beliq API monthly quota is spent, so the live contract was NOT verified by this run.',
			);
			return;
		}
		// A bare "expected 422 to be 200" discards the API's report, which is the
		// only place the failing rule is named. expect()'s message argument does
		// not reliably reach the reporter, so throw with the body instead.
		if (res.status !== 200) {
			throw new Error(`generate returned ${res.status}: ${res.bytes.toString('utf8').slice(0, 4000)}`);
		}
		expect(res.headers.get('content-type')).toContain('application/json');
		expect(res.headers.get('x-schematron-version')).toBeTruthy();
		const generated = readGenerateEnvelope(res.bytes);
		// The item JSON is these fields as sent, and CHANGELOG.md tells workflows that invoiceId is gone.
		expect(generated.fields).not.toHaveProperty('invoiceId');
		expect(generated.document?.contentType).toContain('application/xml');
		xrechnungXml = generated.document!.bytes;
		expect(xrechnungXml.toString('utf8').trimStart().startsWith('<')).toBe(true);

		// The depth the node passes on is the one the API states for the format:
		// GET /v1/rulesets needs no key and costs no quota.
		const rulesets = (await (await fetch(`${baseUrl}/v1/rulesets`)).json()) as {
			data: { rulesets: { format: string; verificationBadgeLabel: string }[] };
		};
		const xrechnung = rulesets.data.rulesets.find((r) => r.format === 'xrechnung');
		expect(xrechnung).toBeDefined();
		const verdict = generated.fields.validationResult as { verificationBadgeLabel?: string };
		expect(verdict.verificationBadgeLabel).toBe(xrechnung!.verificationBadgeLabel);
	}, LIVE_TEST_TIMEOUT_MS);

	it('validates the generated XRechnung', async (ctx) => {
		if (quotaExhausted) ctx.skip();
		const res = await send(
			buildRequest({ operation: 'validate', rawBody: xrechnungXml, rawContentType: 'application/xml', validateFormat: 'auto' }),
		);
		expect(res.status).toBe(200);
		const json = JSON.parse(res.bytes.toString('utf8'));
		expect(typeof json.data.valid).toBe('boolean');
	}, LIVE_TEST_TIMEOUT_MS);

	it('parses the generated XRechnung', async (ctx) => {
		if (quotaExhausted) ctx.skip();
		const res = await send(
			buildRequest({ operation: 'parse', rawBody: xrechnungXml, rawContentType: 'application/xml' }),
		);
		expect(res.status).toBe(200);
		const json = JSON.parse(res.bytes.toString('utf8'));
		expect(json.data.format).toBeDefined();
	}, LIVE_TEST_TIMEOUT_MS);

	it('converts the generated XRechnung to UBL', async (ctx) => {
		if (quotaExhausted) ctx.skip();
		const res = await send(
			buildRequest({ operation: 'convert', rawBody: xrechnungXml, rawContentType: 'application/xml', sourceFormat: 'auto', targetFormat: 'ubl' }),
		);
		expect(res.status).toBe(200);
		expect(res.headers.get('x-target-format')).toBe('ubl');
		expect(res.bytes.length).toBeGreaterThan(0);
	}, LIVE_TEST_TIMEOUT_MS);
});
