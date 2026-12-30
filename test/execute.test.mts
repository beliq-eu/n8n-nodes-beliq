import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
	NodeApiError,
	NodeOperationError,
	type IExecuteFunctions,
	type INode,
	type JsonObject,
} from 'n8n-workflow';
import { Beliq } from '../nodes/Beliq/Beliq.node';

const NODE: INode = {
	id: 'test-node',
	name: 'beliq',
	type: 'n8n-nodes-beliq.beliq',
	typeVersion: 1,
	position: [0, 0],
	parameters: {},
};

/**
 * Stands in for n8n's execution context. No request helper is defined, so a
 * run that got as far as calling the API would fail on that, not on what is
 * asserted here.
 */
function context(
	items: number,
	parameters: Record<string, unknown>,
	continueOnFail = false,
	helpers: Record<string, unknown> = {},
) {
	return {
		getInputData: () => Array.from({ length: items }, () => ({ json: {} })),
		getNodeParameter: (name: string, _index: number, fallback?: unknown) =>
			name in parameters ? parameters[name] : fallback,
		getNode: () => NODE,
		continueOnFail: () => continueOnFail,
		helpers,
	} as unknown as IExecuteFunctions;
}

/**
 * n8n's request helper throws its own NodeApiError around the axios error,
 * whose response carries the status, the headers and the API's envelope.
 */
class AxiosError extends Error {
	constructor(readonly response: { status: number; data: unknown; headers?: Record<string, string> }) {
		super(`Request failed with status code ${response.status}`);
	}
}

const EMPTY_DOCUMENT = { operation: 'validate', inputSource: 'text', inputText: '' };

describe('execute, empty input document', () => {
	it('fails with the node-level error, not an API error, and names the item', async () => {
		const run = new Beliq().execute.call(context(1, EMPTY_DOCUMENT));
		const error = await run.then(
			() => undefined,
			(e: unknown) => e,
		);

		expect(error).toBeInstanceOf(NodeOperationError);
		expect((error as NodeOperationError).message).toBe('The input document is empty');
		expect((error as NodeOperationError).context.itemIndex).toBe(0);
	});

	it('returns the error per item when the node continues on fail', async () => {
		const [output] = await new Beliq().execute.call(context(2, EMPTY_DOCUMENT, true));

		expect(output).toEqual([
			{ json: { error: 'The input document is empty' }, pairedItem: { item: 0 } },
			{ json: { error: 'The input document is empty' }, pairedItem: { item: 1 } },
		]);
	});
});

// beliq answers a request past the account's rate limit with 429 and the
// seconds to wait in Retry-After. The node sends the item's request again after
// that wait, so the item gets its answer instead of the refusal.
describe('execute, the API rate-limits the second item', () => {
	const DOCUMENT = { operation: 'validate', inputSource: 'text', inputText: '<Invoice/>' };
	const ANSWER = { success: true, data: { valid: true } };
	const MESSAGES: Record<string, string> = {
		RATE_LIMITED: 'Rate limit exceeded',
		QUOTA_EXCEEDED: 'Monthly quota exceeded',
	};

	function refusal(code: string, retryAfter: string) {
		return new NodeApiError(
			NODE,
			new AxiosError({
				status: 429,
				headers: { 'retry-after': retryAfter },
				data: { success: false, error: { code, message: MESSAGES[code] } },
			}) as unknown as JsonObject,
		);
	}

	/**
	 * Answers each call with the next entry, the last one repeating: an error is
	 * thrown, anything else is returned as POST /v1/validate's answer. Records
	 * the clock at each call.
	 */
	function helpers(answers: Array<NodeApiError | object>) {
		const calledAt: number[] = [];
		return {
			calledAt,
			httpRequestWithAuthentication: async () => {
				const answer = answers[Math.min(calledAt.length, answers.length - 1)];
				calledAt.push(Date.now());
				if (answer instanceof Error) throw answer;
				return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: answer };
			},
		};
	}

	async function execute(items: number, h: ReturnType<typeof helpers>, continueOnFail = false) {
		const run = new Beliq().execute.call(context(items, DOCUMENT, continueOnFail, h)).then(
			([output]) => output,
			(e: unknown) => e,
		);
		await vi.runAllTimersAsync();
		return run;
	}

	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('waits the Retry-After, sends the request again and returns its answer', async () => {
		const h = helpers([ANSWER, refusal('RATE_LIMITED', '2'), ANSWER]);

		const output = await execute(2, h);

		expect(output).toEqual([
			{ json: { valid: true }, pairedItem: { item: 0 } },
			{ json: { valid: true }, pairedItem: { item: 1 } },
		]);
		expect(h.calledAt).toHaveLength(3);
		expect(h.calledAt[2] - h.calledAt[1]).toBeGreaterThanOrEqual(2000);
		expect(h.calledAt[2] - h.calledAt[1]).toBeLessThan(2500);
	});

	// The API names the cause of a refusal in its error envelope, and n8n shows a
	// failed run by its message and item. Losing either leaves the user with
	// "Request failed with status code 429" on an unnamed item.
	it('fails with the API message and code, and names the item, once three retries are refused', async () => {
		const h = helpers([ANSWER, refusal('RATE_LIMITED', '1')]);

		const error = await execute(2, h);

		expect(error).toBeInstanceOf(NodeApiError);
		expect((error as NodeApiError).message).toBe('Rate limit exceeded (RATE_LIMITED)');
		expect((error as NodeApiError).context.itemIndex).toBe(1);
		expect(h.calledAt).toHaveLength(5);
	});

	it('keeps the first result and returns the message when the node continues on fail', async () => {
		const output = await execute(2, helpers([ANSWER, refusal('RATE_LIMITED', '1')]), true);

		expect(output).toEqual([
			{ json: { valid: true }, pairedItem: { item: 0 } },
			{ json: { error: 'Rate limit exceeded (RATE_LIMITED)' }, pairedItem: { item: 1 } },
		]);
	});

	// A spent allowance returns when the billing period turns, and its
	// Retry-After counts the seconds to that turn.
	it('does not wait out a spent quota', async () => {
		const h = helpers([ANSWER, refusal('QUOTA_EXCEEDED', '120')]);

		const error = await execute(2, h);

		expect((error as NodeApiError).message).toBe('Monthly quota exceeded (QUOTA_EXCEEDED)');
		expect((error as NodeApiError).context.itemIndex).toBe(1);
		expect(h.calledAt).toHaveLength(2);
	});
});

// n8n's request helper hands a JSON answer over already parsed, even with
// `json: false`: validate and parse failed inside n8n 2.41.6 with
// `"[object Object]" is not valid JSON` while every test here passed a string.
describe('execute, the JSON answer of validate and parse', () => {
	const ANSWERS = {
		validate: { success: true, data: { valid: true, errors: [] } },
		parse: { success: true, data: { format: 'cii', invoice: { number: 'INV-1' } } },
	};

	function helpers(body: unknown) {
		return {
			httpRequestWithAuthentication: async () => ({
				statusCode: 200,
				headers: { 'content-type': 'application/json; charset=utf-8' },
				body,
			}),
		};
	}

	const shapes = {
		'already parsed, as n8n passes it': (answer: object) => answer,
		'as a string': (answer: object) => JSON.stringify(answer),
		'as bytes': (answer: object) => Buffer.from(JSON.stringify(answer)),
	};

	for (const [operation, answer] of Object.entries(ANSWERS)) {
		for (const [shape, encode] of Object.entries(shapes)) {
			it(`${operation} returns the data when the body arrives ${shape}`, async () => {
				const parameters = { operation, inputSource: 'text', inputText: '<Invoice/>' };
				const [output] = await new Beliq().execute.call(
					context(1, parameters, false, helpers(encode(answer))),
				);

				expect(output).toEqual([{ json: answer.data, pairedItem: { item: 0 } }]);
			});
		}
	}
});

// Inside n8n the request helper throws n8n's own NodeApiError around the axios
// error. Its message is n8n's generic one for the status ("Bad request - please
// check your parameters"), and re-wrapping it hands the same object back, so the
// API's message and the item index have to be set on that error.
describe('execute, the API refuses and n8n has wrapped the error', () => {
	const ENVELOPE = {
		success: false,
		error: { code: 'INVALID_INVOICE', message: 'Generated invoice failed validation' },
	};

	const bodies = {
		'parsed JSON (validate, parse)': ENVELOPE,
		'bytes (generate, convert)': Buffer.from(JSON.stringify(ENVELOPE)),
	};

	function helpers(data: unknown) {
		return {
			httpRequestWithAuthentication: async () => {
				throw new NodeApiError(NODE, new AxiosError({ status: 422, data }) as unknown as JsonObject);
			},
		};
	}

	const DOCUMENT = { operation: 'validate', inputSource: 'text', inputText: '<Invoice/>' };

	for (const [shape, data] of Object.entries(bodies)) {
		it(`fails with the API message and code, and names the item, for ${shape}`, async () => {
			const run = new Beliq().execute.call(context(2, DOCUMENT, false, helpers(data)));
			const error = await run.then(
				() => undefined,
				(e: unknown) => e,
			);

			expect(error).toBeInstanceOf(NodeApiError);
			expect((error as NodeApiError).message).toBe(
				'Generated invoice failed validation (INVALID_INVOICE)',
			);
			expect((error as NodeApiError).context.itemIndex).toBe(0);
		});

		it(`returns the API message per item on continue on fail, for ${shape}`, async () => {
			const [output] = await new Beliq().execute.call(context(1, DOCUMENT, true, helpers(data)));

			expect(output).toEqual([
				{
					json: { error: 'Generated invoice failed validation (INVALID_INVOICE)' },
					pairedItem: { item: 0 },
				},
			]);
		});
	}
});

// Generate asks for the JSON envelope, because it is the only answer whose body
// carries the verdict's check depth. The document goes on as binary data and
// the envelope's other fields as the item's JSON, as the API sent them. The
// recorded answer is a real one (test/fixtures/generate-envelope-xrechnung.json).
describe('execute, generate reads the JSON envelope', () => {
	interface Recorded {
		headers: Record<string, string>;
		body: { success: boolean; data: Record<string, unknown> & { output: string } };
	}
	const RECORDED = JSON.parse(
		readFileSync(new URL('./fixtures/generate-envelope-xrechnung.json', import.meta.url), 'utf8'),
	) as Recorded;
	const RECORDED_VERDICT = RECORDED.body.data.validationResult as Record<string, unknown>;

	const GENERATE = {
		operation: 'generate',
		standard: 'xrechnung',
		output: 'xml',
		invoice: '{}',
		options: { verify: true, advanced: '{}' },
		outputField: 'data',
	};

	/** n8n's helper, which hands a JSON answer over already parsed, and its binary helper. */
	function helpers(body: unknown, headers: Record<string, string> = RECORDED.headers) {
		return {
			httpRequestWithAuthentication: async () => ({ statusCode: 200, headers, body }),
			prepareBinaryData: async (data: Buffer, fileName: string, mimeType: string) => ({
				data: data.toString('base64'),
				fileName,
				mimeType,
			}),
		};
	}

	function withData(data: Record<string, unknown>) {
		return { ...RECORDED.body, data: { ...RECORDED.body.data, ...data } };
	}

	async function generate(body: unknown) {
		const [output] = await new Beliq().execute.call(context(1, GENERATE, false, helpers(body)));
		return output[0];
	}

	it('hands the decoded document on as binary data', async () => {
		const item = await generate(RECORDED.body);

		expect(item.binary?.data).toEqual({
			data: RECORDED.body.data.output,
			fileName: 'invoice.xml',
			mimeType: 'application/xml',
		});
		expect(Buffer.from(RECORDED.body.data.output, 'base64').toString('utf8')).toContain('CrossIndustryInvoice');
	});

	it('puts the validation result on the item JSON as the API sent it', async () => {
		const item = await generate(RECORDED.body);

		expect(item.json.validationResult).toEqual(RECORDED_VERDICT);
		expect((item.json.validationResult as Record<string, unknown>).verificationBadgeLabel).toBe(
			RECORDED_VERDICT.verificationBadgeLabel,
		);
		expect(item.json.sha256).toBe(RECORDED.body.data.sha256);
		expect(item.json.schematronVersion).toBe(RECORDED.headers['x-schematron-version']);
		expect(item.json.sizeBytes).toBe(Buffer.from(RECORDED.body.data.output, 'base64').length);
		expect(item.json).not.toHaveProperty('output');
	});

	it('names no depth where the API stated none', async () => {
		const { verificationTier, verificationBadge, verificationBadgeLabel, ...unbadged } = RECORDED_VERDICT;
		expect([verificationTier, verificationBadge, verificationBadgeLabel].every(Boolean)).toBe(true);

		const item = await generate(withData({ validationResult: unbadged }));

		expect(item.json.validationResult).toEqual(unbadged);
		expect(JSON.stringify(item.json)).not.toContain(String(verificationBadgeLabel));
		expect(JSON.stringify(item.json)).not.toContain('verificationBadge');
	});

	it('names the file after the content type the envelope carries', async () => {
		// The PDF answer's own fields, as the API sent them for a ZUGFeRD PDF on 2026-10-25.
		const item = await generate(withData({ contentType: 'application/pdf', pdfKind: 'hybrid' }));

		expect(item.binary?.data).toMatchObject({ fileName: 'invoice.pdf', mimeType: 'application/pdf' });
		expect(item.json.pdfKind).toBe('hybrid');
	});

	it('types no document whose content type the API did not send', async () => {
		const { contentType: _contentType, ...data } = RECORDED.body.data;

		const item = await generate({ success: true, data });

		expect(item.binary).toBeUndefined();
		expect(item.json).toEqual(data);
	});

	// The API's generate route ends with this answer when the engine returned no
	// document of the requested kind: the verdict and the document's identity, no
	// `output`, `contentType` or `sha256`.
	it('passes an answer with no document on as the item JSON, with no binary', async () => {
		const { format, standard, profile, validationResult } = RECORDED.body.data;
		const data = { format, standard, profile, validationResult };

		const item = await generate({ success: true, data });

		expect(item).toEqual({ json: data, pairedItem: { item: 0 } });
	});
});

describe('execute, convert reads the lost elements from their header', () => {
	const CONVERT = {
		operation: 'convert',
		inputSource: 'text',
		inputText: '<Invoice/>',
		targetFormat: 'ubl',
		options: { sourceFormat: 'auto', advanced: '{}' },
		outputField: 'data',
	};

	async function convert(lostElements: unknown[], lostElementsCount: number) {
		const headers = {
			'content-type': 'application/xml',
			'x-target-format': 'ubl',
			'x-lost-elements-count': String(lostElementsCount),
			'x-lost-elements': JSON.stringify(lostElements),
		};
		const [output] = await new Beliq().execute.call(
			context(1, CONVERT, false, {
				httpRequestWithAuthentication: async () => ({
					statusCode: 200,
					headers,
					body: Buffer.from('<Invoice>converted</Invoice>'),
				}),
				prepareBinaryData: async (data: Buffer, fileName: string, mimeType: string) => ({
					data: data.toString('base64'),
					fileName,
					mimeType,
				}),
			}),
		);
		return output[0].json;
	}

	it('puts each lost element on the item JSON as the object the API sent', async () => {
		// From the worked example at https://docs.beliq.eu/api-reference/convert/#lostelement-schema
		const lost = {
			path: '/Invoice/{urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2}AccountingSupplierParty/{urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2}Party/cbc:EndpointID',
			value: null,
			reason: 'Peppol endpoint stripped (target is not peppol-bis)',
			severity: 'info',
			acceptableLoss: true,
		};
		const json = await convert([lost], 1);

		expect(json.lostElementsCount).toBe(1);
		expect(json.lostElements).toEqual([lost]);
	});

	it('passes on the one truncation entry of a list past the header cap, with the exact count', async () => {
		const truncated = {
			truncated: true,
			reason: 'Audit list exceeded 6144 bytes (412 entries); see X-Lost-Elements-Count for the exact count.',
		};
		const json = await convert([truncated], 412);

		expect(json.lostElementsCount).toBe(412);
		expect(json.lostElements).toEqual([truncated]);
	});
});

// The optional fields live in each operation's Options collection. A field the
// user did not add is absent from it, and the request then carries the
// field's default.
describe('execute, the Options collection', () => {
	interface Sent {
		qs?: Record<string, unknown>;
		body?: unknown;
		headers?: Record<string, string>;
	}

	async function send(parameters: Record<string, unknown>): Promise<Sent> {
		let sent: Sent | undefined;
		await new Beliq().execute.call(
			context(1, parameters, false, {
				httpRequestWithAuthentication: async (_credential: string, options: Sent) => {
					sent = options;
					return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: { data: {} } };
				},
			}),
		);
		return sent!;
	}

	const GENERATE = { operation: 'generate', standard: 'xrechnung', output: 'xml', invoice: '{}' };
	const DOCUMENT = { inputSource: 'text', inputText: '<Invoice/>' };

	it('validates a generated document when Validate Result was not added', async () => {
		expect((await send(GENERATE)).body).toMatchObject({ verify: true });
	});

	it('sends Validate Result and Advanced (JSON) from the collection on Generate', async () => {
		const sent = await send({ ...GENERATE, options: { verify: false, advanced: '{"pdfTemplateId":"tpl-1"}' } });

		expect(sent.body).toMatchObject({ verify: false, pdfTemplateId: 'tpl-1' });
	});

	it('sends the Validate options as query parameters and the content type as the header', async () => {
		const sent = await send({
			operation: 'validate',
			...DOCUMENT,
			options: {
				validateFormat: 'cii',
				franceCtc: true,
				inputContentType: 'application/pdf',
				advanced: '{"strict":true}',
			},
		});

		expect(sent.qs).toEqual({ format: 'cii', franceCtc: true, strict: true });
		expect(sent.headers?.['Content-Type']).toBe('application/pdf');
	});

	it('auto-detects the format and sniffs the content type when Validate has no options', async () => {
		const sent = await send({ operation: 'validate', ...DOCUMENT });

		expect(sent.qs).toEqual({ format: 'auto', franceCtc: false });
		expect(sent.headers?.['Content-Type']).toBe('application/xml');
	});

	it('sends no format hint on Parse', async () => {
		const sent = await send({ operation: 'parse', ...DOCUMENT, options: { advanced: '{"strict":true}' } });

		expect(sent.qs).toEqual({ strict: true });
	});

	it('sends the Convert options as query parameters', async () => {
		const sent = await send({
			operation: 'convert',
			...DOCUMENT,
			targetFormat: 'ubl',
			options: { sourceFormat: 'cii', dropFranceCtcOverlay: true },
		});

		expect(sent.qs).toEqual({ sourceFormat: 'cii', targetFormat: 'ubl', dropFranceCtcOverlay: true });
	});
});
