import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	NodeApiError,
	NodeOperationError,
	type IExecuteFunctions,
	type IHttpRequestOptions,
	type INode,
	type JsonObject,
} from 'n8n-workflow';
import {
	REQUEST_TIMEOUT_MS,
	RETRY_BUDGET_MS,
	beliqApiRequest,
	buildRequest,
	type BeliqParams,
} from '../nodes/Beliq/GenericFunctions';

/**
 * Captures what the node hands n8n's authenticated-request helper. The helper is
 * the framework boundary, so it is the one thing doubled here; everything
 * asserted is the option object our own code builds.
 */
function capturing(): { calls: IHttpRequestOptions[]; ctx: IExecuteFunctions } {
	const calls: IHttpRequestOptions[] = [];
	const ctx = {
		helpers: {
			httpRequestWithAuthentication: async (
				_credentialsType: string,
				options: IHttpRequestOptions,
			) => {
				calls.push(options);
				return { body: {}, headers: {}, statusCode: 200 };
			},
		},
	} as unknown as IExecuteFunctions;

	return { calls, ctx };
}

const CASES: Array<{ label: string; params: BeliqParams }> = [
	{
		label: 'generate (JSON in, JSON envelope out)',
		params: {
			operation: 'generate',
			standard: 'xrechnung',
			output: 'xml',
			invoice: { number: 'INV-1' },
		},
	},
	{
		label: 'validate (bytes in, JSON out)',
		params: {
			operation: 'validate',
			rawBody: Buffer.from('<Invoice/>'),
			rawContentType: 'application/xml',
		},
	},
	{
		label: 'convert (bytes in, bytes out)',
		params: {
			operation: 'convert',
			rawBody: Buffer.from('<Invoice/>'),
			rawContentType: 'application/xml',
			sourceFormat: 'ubl',
			targetFormat: 'cii',
		},
	},
];

describe('beliqApiRequest deadline', () => {
	it.each(CASES)('sends an explicit timeout on $label', async ({ params }) => {
		const { calls, ctx } = capturing();

		await beliqApiRequest.call(ctx, buildRequest(params));

		expect(calls).toHaveLength(1);
		expect(calls[0].timeout).toBe(REQUEST_TIMEOUT_MS);
	});

	it('sits above the API request timeout the engine budget is sized against', () => {
		// beliq-api caps a request at 120s and the engine call at 75s. A deadline
		// under 75s would abandon a generate the server is still working on.
		expect(REQUEST_TIMEOUT_MS).toBeGreaterThan(75_000);
	});
});

describe('beliqApiRequest Accept header', () => {
	it('asks generate for the JSON envelope and has n8n parse it', async () => {
		const { calls, ctx } = capturing();

		const generate = CASES.find(({ params }) => params.operation === 'generate')!;
		await beliqApiRequest.call(ctx, buildRequest(generate.params));

		expect(calls[0].headers).toMatchObject({ Accept: 'application/json' });
		expect(calls[0].json).toBe(true);
		expect(calls[0].encoding).toBeUndefined();
	});

	it.each(CASES.filter(({ params }) => params.operation !== 'generate'))(
		'sends no Accept header on $label',
		async ({ params }) => {
			const { calls, ctx } = capturing();

			await beliqApiRequest.call(ctx, buildRequest(params));

			expect(calls[0].headers).not.toHaveProperty('Accept');
		},
	);
});

// The retry is for a rate limit only. Each case answers through n8n's request
// helper as it throws inside n8n: its NodeApiError around the axios error.
describe('beliqApiRequest, a refused request', () => {
	const NODE: INode = {
		id: 'test-node',
		name: 'beliq',
		type: 'n8n-nodes-beliq.beliq',
		typeVersion: 1,
		position: [0, 0],
		parameters: {},
	};

	class AxiosError extends Error {
		constructor(readonly response: { status: number; data: unknown; headers: Record<string, string> }) {
			super(`Request failed with status code ${response.status}`);
		}
	}

	function refusal(status: number, code: string, headers: Record<string, string> = {}) {
		return new NodeApiError(
			NODE,
			new AxiosError({
				status,
				headers,
				data: { success: false, error: { code, message: code } },
			}) as unknown as JsonObject,
		);
	}

	const OK = { body: { data: {} }, headers: {}, statusCode: 200 };

	/** Answers each call with the next entry, the last one repeating, and records the clock at each call. */
	function answering(answers: Array<NodeApiError | typeof OK>, cancel?: AbortSignal) {
		const calledAt: number[] = [];
		const ctx = {
			getNode: () => NODE,
			getExecutionCancelSignal: () => cancel,
			helpers: {
				httpRequestWithAuthentication: async () => {
					const answer = answers[Math.min(calledAt.length, answers.length - 1)];
					calledAt.push(Date.now());
					if (answer instanceof Error) throw answer;
					return answer;
				},
			},
		} as unknown as IExecuteFunctions;
		return { calledAt, ctx };
	}

	const VALIDATE = buildRequest({ operation: 'validate', rawBody: Buffer.from('<Invoice/>') });

	async function send(ctx: IExecuteFunctions) {
		const result = beliqApiRequest.call(ctx, VALIDATE).then(
			(response) => response,
			(e: unknown) => e,
		);
		await vi.runAllTimersAsync();
		return result;
	}

	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('backs off from half a second when the 429 names no Retry-After', async () => {
		const { calledAt, ctx } = answering([refusal(429, 'RATE_LIMITED'), OK]);

		expect(await send(ctx)).toEqual(OK);
		expect(calledAt[1] - calledAt[0]).toBeGreaterThanOrEqual(500);
		expect(calledAt[1] - calledAt[0]).toBeLessThan(1000);
	});

	it('reads a Retry-After given as an HTTP date as no delay in seconds', async () => {
		const date = new Date(Date.now() + 60_000).toUTCString();
		const { calledAt, ctx } = answering([refusal(429, 'RATE_LIMITED', { 'retry-after': date }), OK]);

		expect(await send(ctx)).toEqual(OK);
		expect(calledAt[1] - calledAt[0]).toBeLessThan(1000);
	});

	it('finds Retry-After whatever the case of its name', async () => {
		const { calledAt, ctx } = answering([refusal(429, 'RATE_LIMITED', { 'Retry-After': '3' }), OK]);

		expect(await send(ctx)).toEqual(OK);
		expect(calledAt[1] - calledAt[0]).toBeGreaterThanOrEqual(3000);
	});

	it.each([
		['a 429 for the document ceiling', refusal(429, 'DOCUMENT_CEILING_REACHED', { 'retry-after': '5' })],
		['a 503', refusal(503, 'DATABASE_UNAVAILABLE', { 'retry-after': '5' })],
		['a 422', refusal(422, 'INVALID_INVOICE')],
	])('passes %s on at once', async (_label, error) => {
		const { calledAt, ctx } = answering([error, OK]);

		expect(await send(ctx)).toBe(error);
		expect(calledAt).toHaveLength(1);
	});

	it('passes a node error from the helper on as it is', async () => {
		const missing = new NodeOperationError(NODE, 'Node does not have any credentials set');
		const { calledAt, ctx } = answering([missing as unknown as NodeApiError, OK]);

		expect(await send(ctx)).toBe(missing);
		expect(calledAt).toHaveLength(1);
	});

	it('starts no retry whose wait ends past the budget from the first attempt', async () => {
		const throttled = refusal(429, 'ACCOUNT_THROTTLED', { 'retry-after': '600' });
		const { calledAt, ctx } = answering([throttled, throttled, OK]);

		expect(await send(ctx)).toBe(throttled);
		expect(calledAt).toHaveLength(2);
		expect(calledAt[1] - calledAt[0]).toBeGreaterThanOrEqual(600_000);
		expect(2 * 600_000).toBeGreaterThan(RETRY_BUDGET_MS);
	});

	it('stops waiting when the execution is cancelled', async () => {
		const cancel = new AbortController();
		const { calledAt, ctx } = answering(
			[refusal(429, 'RATE_LIMITED', { 'retry-after': '30' }), OK],
			cancel.signal,
		);

		const result = beliqApiRequest.call(ctx, VALIDATE).then(
			(response) => response,
			(e: unknown) => e,
		);
		await vi.advanceTimersByTimeAsync(1000);
		cancel.abort(new Error('The execution was canceled'));
		await vi.runAllTimersAsync();

		expect(await result).toEqual(new Error('The execution was canceled'));
		expect(calledAt).toHaveLength(1);
	});
});
