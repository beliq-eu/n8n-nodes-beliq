import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import type { INodeProperties } from 'n8n-workflow';
import { Beliq } from '../nodes/Beliq/Beliq.node';
import {
	FACTURX_PROFILES_BY_STANDARD,
	NOT_OFFERED,
	QUOTA_EXHAUSTED_CODES,
	resolveGenerateTarget,
} from '../nodes/Beliq/GenericFunctions';

// The dropdowns are hand-written copies of the API's enums. This suite compares
// them with test/fixtures/api-surface.json, a snapshot of the enums in
// https://api.beliq.eu/openapi.json and of the badge GET /v1/rulesets reports
// per format, which `npm run surface:sync` rewrites. After a sync, a value the
// API added fails here until a dropdown offers it or NOT_OFFERED says why not,
// and a value the API dropped fails until the dropdown stops offering it.

interface ApiSurface {
	enums: Record<string, Record<string, string[]>>;
	badges: Record<string, string>;
	errorCodes: Record<string, Record<string, string[]>>;
}

const surface = JSON.parse(
	readFileSync(new URL('./fixtures/api-surface.json', import.meta.url), 'utf8'),
) as ApiSurface;

const topLevel = new Beliq().description.properties;

/** Every field of the node: the top-level ones and those inside each Options collection. */
const properties: INodeProperties[] = topLevel.flatMap((p) =>
	p.type === 'collection' ? [p, ...(p.options as INodeProperties[])] : [p],
);

interface Option {
	name: string;
	value: string;
	description?: string;
}

function optionsOf(field: string): Option[] {
	const fields = properties.filter((p) => p.name === field && p.type === 'options');
	expect(fields.length, `no options field named ${field}`).toBeGreaterThan(0);
	return fields.flatMap((p) => p.options as Option[]);
}

function valuesOf(field: string): string[] {
	return [...new Set(optionsOf(field).map((o) => o.value))];
}

/** What the node can put into each enum-typed request field, read off its dropdowns. */
const OFFERED: Record<string, () => string[]> = {
	'generate.standard': () => valuesOf('standard').map((v) => resolveGenerateTarget(v).standard),
	'generate.profile': () => [
		...valuesOf('facturxProfile'),
		...valuesOf('standard').flatMap((v) => resolveGenerateTarget(v).profile ?? []),
	],
	'generate.facturxProfile': () => valuesOf('facturxProfile'),
	'generate.output': () => valuesOf('output'),
	'validate.format': () => valuesOf('validateFormat'),
	// Parse has no Format field: every value has its reason in NOT_OFFERED.
	'parse.format': () => [],
	'convert.sourceFormat': () => valuesOf('sourceFormat'),
	'convert.targetFormat': () => valuesOf('targetFormat'),
	'convert.targetProfile': () => valuesOf('targetProfile'),
};

const ENUMS: [string, string[]][] = Object.entries(surface.enums).flatMap(([operation, fields]) =>
	Object.entries(fields).map(([field, values]): [string, string[]] => [`${operation}.${field}`, values]),
);

describe('the dropdowns against the API enums', () => {
	it('covers every enum in the snapshot', () => {
		expect(ENUMS.map(([key]) => key).sort()).toEqual(Object.keys(OFFERED).sort());
	});

	it.for(ENUMS)('%s: every value the API accepts is offered or has a reason', ([key, accepted]) => {
		const offered = new Set(OFFERED[key]());
		const withheld = NOT_OFFERED[key] ?? {};
		const unaccounted = accepted.filter((v) => !offered.has(v) && !(v in withheld));
		expect(unaccounted).toEqual([]);
	});

	it.for(ENUMS)('%s: every value offered is one the API accepts', ([key, accepted]) => {
		expect(OFFERED[key]().filter((v) => !accepted.includes(v))).toEqual([]);
	});

	it('names a reason only for a value the API accepts and no dropdown offers', () => {
		const enums = Object.fromEntries(ENUMS);
		for (const [key, withheld] of Object.entries(NOT_OFFERED)) {
			expect(Object.keys(enums), key).toContain(key);
			const offered = OFFERED[key]();
			for (const [value, reason] of Object.entries(withheld)) {
				expect(enums[key], `${key} ${value}`).toContain(value);
				expect(offered, `${key} ${value}`).not.toContain(value);
				expect(reason.trim().length, `${key} ${value}`).toBeGreaterThan(0);
			}
		}
	});

	it('accepts on each hybrid standard only profiles in the Factur-X enum', () => {
		const accepted = surface.enums.generate.facturxProfile;
		const perStandard = Object.values(FACTURX_PROFILES_BY_STANDARD).flat();
		expect(perStandard.filter((v) => !accepted.includes(v))).toEqual([]);
		expect(accepted.filter((v) => !perStandard.includes(v))).toEqual([]);
	});
});

// The Standard dropdown's values are the API's, except Factur-X, which the
// rulesets catalog spells with a hyphen.
const rulesetsFormat = (standard: string) => (standard === 'facturx' ? 'factur-x' : standard);

// A CII or UBL document can be any of several formats, so those hints and
// Auto-Detect name no single catalog format. The national hints each name one.
const VALIDATE_FORMAT_TO_RULESETS_FORMAT: Record<string, string> = {
	fatturapa: 'fatturapa',
	facturae: 'facturae',
	eslog: 'eslog',
	poland_ksef_fa3: 'ksef',
};

// No dropdown names a badge: the check depth a user sees is the
// verificationBadgeLabel the API sends with each verdict. The snapshot still
// holds each format's badge id, so a format the catalog drops, or one it lists
// with no badge, fails here after a sync.
describe('each format in the GET /v1/rulesets snapshot', () => {
	it('offers a Generate standard for every format in the catalog', () => {
		expect(valuesOf('standard').map(rulesetsFormat).sort()).toEqual(Object.keys(surface.badges).sort());
	});

	it.for(optionsOf('standard'))('Generate $name has a badge id in the catalog', (option) => {
		expect(surface.badges[rulesetsFormat(option.value)]).toMatch(/^[a-z-]+$/);
	});

	it('names a catalog format for every Validate format, or is a syntax hint', () => {
		const unmapped = valuesOf('validateFormat').filter((v) => !(v in VALIDATE_FORMAT_TO_RULESETS_FORMAT));
		expect(unmapped.sort()).toEqual(['auto', 'cii', 'ubl']);
	});

	it.for(Object.entries(VALIDATE_FORMAT_TO_RULESETS_FORMAT))(
		'Validate %s has a badge id in the catalog',
		([value, format]) => {
			expect(valuesOf('validateFormat')).toContain(value);
			expect(surface.badges[format]).toMatch(/^[a-z-]+$/);
		},
	);
});

// A typed label goes stale with green tests when the API rewords it, so none is
// typed: not in an option, a field description or the README.
const BADGE_LABEL_SHAPE = /\b[A-Za-z]+-checked\b/;

describe('no typed badge label', () => {
	it('in any option or field description', () => {
		const texts = properties.flatMap((p) => [
			p.description ?? '',
			...((p.options as Option[] | undefined) ?? []).map((o) => o.description ?? ''),
		]);
		expect(texts.filter((t) => BADGE_LABEL_SHAPE.test(t))).toEqual([]);
	});

	it('in the README', () => {
		const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
		expect(readme.split('\n').filter((line) => BADGE_LABEL_SHAPE.test(line))).toEqual([]);
	});
});

describe('the README', () => {
	const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
	const offersLine = readme.split('\n').find((line) => line.startsWith('Generate Invoice offers '));

	it.for(optionsOf('standard'))('names Generate $name among the formats it offers', (option) => {
		expect(offersLine, 'no "Generate Invoice offers" line').toBeDefined();
		// Case-insensitive because n8n's scanner forces title case on the label ("E-SLOG")
		// while the README keeps the format's own spelling ("e-SLOG").
		const label = option.name.split(' (')[0].toLowerCase();
		const offered = offersLine!
			.slice('Generate Invoice offers '.length)
			.replace(/\.$/, '')
			.split(/, | and /)
			.map((format) => format.toLowerCase());
		expect(offered).toContain(label);
	});
});

describe('fields shown for some standards only', () => {
	it('name standards the Standard dropdown offers', () => {
		const standards = valuesOf('standard');
		const conditional = properties.filter((p) => p.displayOptions?.show?.standard);
		expect(conditional.length).toBeGreaterThan(0);
		for (const property of conditional) {
			for (const standard of property.displayOptions!.show!.standard as string[]) {
				expect(standards, `${property.name} is shown for ${standard}`).toContain(standard);
			}
		}
	});
});

describe('the shipped templates', () => {
	const dir = new URL('../templates/', import.meta.url);
	const files = readdirSync(dir).filter((f) => f.endsWith('.json'));

	it('are found', () => {
		expect(files.length).toBeGreaterThan(0);
	});

	it.for(files)('%s sets only fields the node has, and each dropdown to a value it offers', (file) => {
		const { nodes } = JSON.parse(readFileSync(new URL(file, dir), 'utf8')) as {
			nodes: { name: string; type: string; parameters: Record<string, unknown> }[];
		};
		const beliqNodes = nodes.filter((n) => n.type === 'n8n-nodes-beliq.beliq');
		expect(beliqNodes.length).toBeGreaterThan(0);

		const dropdowns = new Set(properties.filter((p) => p.type === 'options').map((p) => p.name));
		const topLevelNames = new Set(topLevel.map((p) => p.name));
		for (const node of beliqNodes) {
			const operation = node.parameters.operation as string;
			const collection = topLevel.find(
				(p) => p.type === 'collection' && (p.displayOptions?.show?.operation as string[]).includes(operation),
			)!;
			const optionNames = (collection.options as INodeProperties[]).map((o) => o.name);
			const { options: setOptions = {} } = node.parameters as { options?: Record<string, unknown> };
			expect(Object.keys(node.parameters).filter((k) => !topLevelNames.has(k)), node.name).toEqual([]);
			expect(Object.keys(setOptions).filter((k) => !optionNames.includes(k)), node.name).toEqual([]);

			const { options = {}, ...fields } = node.parameters as { options?: Record<string, unknown> };
			for (const [field, value] of Object.entries({ ...fields, ...options })) {
				if (!dropdowns.has(field)) continue;
				expect(valuesOf(field), `${node.name}: ${field}`).toContain(value);
			}
		}
	});
});

// n8n's review of community nodes asks for optional fields in a collection, not
// at the top level of the node.
describe('the top-level fields', () => {
	it('are each required, the operation, or the Options collection', () => {
		const optional = topLevel.filter(
			(p) => !p.required && p.name !== 'operation' && p.type !== 'collection',
		);
		expect(optional.map((p) => p.name)).toEqual([]);
	});

	it('include an Options collection for every operation', () => {
		const collections = topLevel.filter((p) => p.type === 'collection' && p.name === 'options');
		const operations = collections.flatMap((p) => p.displayOptions?.show?.operation as string[]);
		expect(operations.sort()).toEqual(['convert', 'generate', 'parse', 'validate']);
	});

	it('include no notice', () => {
		expect(topLevel.filter((p) => p.type === 'notice')).toEqual([]);
	});
});

describe('each Options collection', () => {
	it.for(topLevel.filter((p) => p.type === 'collection'))(
		'%# lists its fields in display-name order',
		(collection) => {
			const names = (collection.options as INodeProperties[]).map((o) => o.displayName);
			expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
		},
	);
});

// A 429 with one of these codes is not retried. A code the API renamed would
// otherwise be retried against a Retry-After of weeks.
describe('the 429 codes the retry passes on at once', () => {
	it.each(Object.entries(surface.errorCodes))('are error codes of the 429 on %s', (_operation, codes) => {
		for (const code of QUOTA_EXHAUSTED_CODES) expect(codes['429']).toContain(code);
	});

	it('cover the four operations', () => {
		expect(Object.keys(surface.errorCodes).sort()).toEqual(['convert', 'generate', 'parse', 'validate']);
	});
});
