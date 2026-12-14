import {
	NodeApiError,
	NodeConnectionTypes,
	NodeOperationError,
	type IDataObject,
	type IExecuteFunctions,
	type INodeExecutionData,
	type INodeProperties,
	type INodeType,
	type INodeTypeDescription,
	type JsonObject,
} from 'n8n-workflow';

import {
	beliqApiRequest,
	bodyToBuffer,
	buildRequest,
	defaultFilename,
	extractApiErrorMessage,
	parseJsonBody,
	readGenerateEnvelope,
	resolveGenerateTarget,
	sniffContentType,
	type BeliqOperation,
	type BeliqParams,
} from './GenericFunctions';

// The option lists below are copies of the enums in the API's openapi.json.
// test/apiSurface.test.mts compares them with test/fixtures/api-surface.json,
// which `npm run surface:sync` rewrites from openapi.json and GET /v1/rulesets.
// A value the API accepts and no list offers is in NOT_OFFERED
// (GenericFunctions.ts) with its reason. No option names a format's badge: the
// check depth a user sees is the verificationBadgeLabel the API sends with each
// verdict, as it sent it.

const DEFAULT_INVOICE = JSON.stringify(
	{
		number: 'INV-2026-001',
		issueDate: '2026-01-15',
		dueDate: '2026-02-14',
		currencyCode: 'EUR',
		buyerReference: 'BUYER-REF-01',
		seller: {
			name: 'Seller GmbH',
			vatId: 'DE123456789',
			contactName: 'Anna Muster',
			email: 'billing@seller.example',
			phone: '+49 30 1234567',
			address: { street: 'Hauptstrasse 1', city: 'Berlin', postalCode: '10115', countryCode: 'DE' },
		},
		buyer: {
			name: 'Buyer SARL',
			vatId: 'FR12345678901',
			address: { street: 'Rue de la Paix 2', city: 'Paris', postalCode: '75002', countryCode: 'FR' },
		},
		lines: [
			{
				description: 'Consulting services',
				quantity: 10,
				unitCode: 'HUR',
				unitPrice: 100,
				lineTotal: 1000,
				vatRate: 19,
				vatCategoryCode: 'S',
			},
		],
		taxSummary: [{ vatCategoryCode: 'S', vatRate: 19, taxableAmount: 1000, taxAmount: 190 }],
		paymentMeans: { typeCode: '58', iban: 'DE89370400440532013000' },
		totalNetAmount: 1000,
		totalTaxAmount: 190,
		totalGrossAmount: 1190,
	},
	null,
	2,
);

// The optional fields of each operation, in one Options collection per
// operation. Each list is in display-name order, as n8n's lint asks of a
// collection.

const ADVANCED_OPTION: INodeProperties = {
	displayName: 'Advanced (JSON)',
	name: 'advanced',
	type: 'json',
	default: '{}',
	description:
		'Raw JSON deep-merged into the request body (Generate) or query string (Validate, Parse, Convert), for body fields and query parameters that have no field of their own. Request headers such as Beliq-Ruleset cannot be set here.',
};

const INPUT_CONTENT_TYPE_OPTION: INodeProperties = {
	displayName: 'Input Content Type',
	name: 'inputContentType',
	type: 'options',
	options: [
		{ name: 'Auto-Detect', value: 'auto' },
		{ name: 'XML', value: 'application/xml' },
		{ name: 'PDF', value: 'application/pdf' },
	],
	default: 'auto',
	description: 'Content type of the input document',
};

function optionsCollection(operation: BeliqOperation, fields: INodeProperties[]): INodeProperties {
	return {
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		options: fields,
		displayOptions: { show: { operation: [operation] } },
	};
}

const OPTIONS: Record<BeliqOperation, INodeProperties> = {
	generate: optionsCollection('generate', [
		ADVANCED_OPTION,
		{
			displayName: 'Validate Result',
			name: 'verify',
			type: 'boolean',
			default: true,
			description:
				'Whether to validate the generated document. When off, no rule set runs: validationResult.verified is false, valid: false then means nothing was checked, and no check depth is named. Read verified before valid.',
		},
	]),
	validate: optionsCollection('validate', [
		ADVANCED_OPTION,
		{
			displayName: 'Apply France CTC Overlay',
			name: 'franceCtc',
			type: 'boolean',
			default: false,
			description: 'Whether to also apply the French CTC (Flux 2) Schematron overlay',
		},
		{
			displayName: 'Format',
			name: 'validateFormat',
			type: 'options',
			options: [
				{ name: 'Auto-Detect', value: 'auto' },
				{ name: 'CII', value: 'cii' },
				{
					// Title case for n8n's verification scanner, as on Generate Standard.
					name: 'E-SLOG',
					value: 'eslog',
				},
				{
					name: 'Facturae',
					value: 'facturae',
				},
				{
					name: 'FatturaPA',
					value: 'fatturapa',
				},
				{
					name: 'KSeF FA(3)',
					value: 'poland_ksef_fa3',
				},
				{ name: 'UBL', value: 'ubl' },
			],
			default: 'auto',
			description:
				'Hint the expected format, or auto-detect from the document. The result names how deep its check went in verificationBadgeLabel, as the API states it; a result without it states no depth.',
		},
		INPUT_CONTENT_TYPE_OPTION,
	]),
	// POST /v1/parse reads the syntax from the document and ignores its
	// format hint, so Parse offers none.
	parse: optionsCollection('parse', [ADVANCED_OPTION, INPUT_CONTENT_TYPE_OPTION]),
	convert: optionsCollection('convert', [
		ADVANCED_OPTION,
		{
			displayName: 'Drop France CTC Overlay',
			name: 'dropFranceCtcOverlay',
			type: 'boolean',
			default: false,
			description: 'Whether to drop the French CTC overlay when the target cannot carry it (lossy)',
		},
		INPUT_CONTENT_TYPE_OPTION,
		{
			displayName: 'Source Format',
			name: 'sourceFormat',
			type: 'options',
			options: [
				{ name: 'Auto-Detect', value: 'auto' },
				{ name: 'CII', value: 'cii' },
				{ name: 'Factur-X', value: 'facturx' },
				{ name: 'Peppol BIS', value: 'peppol-bis' },
				{ name: 'UBL', value: 'ubl' },
				{ name: 'XRechnung', value: 'xrechnung' },
				{ name: 'ZUGFeRD', value: 'zugferd' },
			],
			default: 'auto',
			description: 'The source format, or auto-detect from the document',
		},
	]),
};

/** The operation's options as set, with each option not added at its declared default. */
function optionValues(operation: BeliqOperation, set: IDataObject): IDataObject {
	const fields = OPTIONS[operation].options as INodeProperties[];
	return { ...Object.fromEntries(fields.map((f) => [f.name, f.default])), ...set };
}

function parseJson(value: unknown): IDataObject | undefined {
	if (value === undefined || value === null || value === '') return undefined;
	if (typeof value === 'object') return value as IDataObject;
	if (typeof value === 'string') {
		const parsed = JSON.parse(value) as unknown;
		return typeof parsed === 'object' && parsed !== null ? (parsed as IDataObject) : undefined;
	}
	return undefined;
}

export class Beliq implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'beliq',
		name: 'beliq',
		icon: { light: 'file:beliq.svg', dark: 'file:beliq.svg' },
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"]}}',
		description:
			'Generate, validate, parse and convert e-invoices (XRechnung, ZUGFeRD, Factur-X, Peppol BIS, NLCIUS, FatturaPA, Facturae, e-SLOG, KSeF FA(3))',
		defaults: {
			name: 'beliq',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		credentials: [
			{
				name: 'beliqApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Generate Invoice',
						value: 'generate',
						description: 'Build an e-invoice document from invoice data, with its validation result',
						action: 'Generate an invoice document',
					},
					{
						name: 'Validate Invoice',
						value: 'validate',
						description: 'Check an XML or PDF invoice against the rule packs and schemas of its format',
						action: 'Validate an invoice document',
					},
					{
						name: 'Parse Invoice',
						value: 'parse',
						description: 'Extract a structured invoice object from an XML or PDF document',
						action: 'Parse an invoice document',
					},
					{
						name: 'Convert Invoice',
						value: 'convert',
						description: 'Convert an invoice document from one format to another',
						action: 'Convert an invoice document',
					},
				],
				default: 'generate',
			},

			// ----- Generate -----
			{
				displayName: 'Standard',
				name: 'standard',
				type: 'options',
				required: true,
				options: [
					{
						// The format is spelled "e-SLOG". n8n's verification scanner
						// (@n8n/scan-community-package) enforces title case on option names and
						// ignores inline eslint-disable comments, so only "E-SLOG" passes it.
						name: 'E-SLOG (Slovenia)',
						value: 'eslog',
					},
					{
						name: 'Factur-X',
						value: 'facturx',
					},
					{
						name: 'Facturae (Spain)',
						value: 'facturae',
					},
					{
						name: 'FatturaPA (Italy)',
						value: 'fatturapa',
						description: 'Ordinaria, format FPR12',
					},
					{
						name: 'KSeF FA(3) (Poland)',
						value: 'ksef',
						description:
							'Ordinary VAT invoices in PLN between Polish parties, at VAT rates 23, 22, 8, 7 and 5 only. beliq does not submit to KSeF.',
					},
					{
						name: 'NLCIUS (Netherlands)',
						value: 'nlcius',
					},
					{
						name: 'Peppol BIS',
						value: 'peppol-bis',
					},
					{
						name: 'XRechnung',
						value: 'xrechnung',
					},
					{
						name: 'ZUGFeRD',
						value: 'zugferd',
					},
				],
				default: 'xrechnung',
				description:
					'The e-invoice standard to generate. How deep the check of the generated document went comes back in validationResult.verificationBadgeLabel, as the API states it; a result without it states no depth.',
				displayOptions: { show: { operation: ['generate'] } },
			},
			{
				displayName: 'Output',
				name: 'output',
				type: 'options',
				required: true,
				// "PDF" without a qualifier: whether it is a hybrid PDF/A-3 or a
				// visualization with no embedded XML depends on the chosen standard,
				// which a static label cannot say. The description carries that.
				options: [
					{ name: 'PDF', value: 'pdf' },
					{ name: 'XML', value: 'xml' },
				],
				default: 'xml',
				description:
					'XML returns the invoice as text. PDF returns a hybrid PDF/A-3 with the XML embedded for Factur-X and ZUGFeRD. Every other standard has no hybrid form, so PDF returns a visualization with no XML inside it, and the legal document stays the XML. NLCIUS always returns XML, whatever this field says. With PDF, validationResult judges the invoice XML: the one embedded in a hybrid PDF, or for a visualization the XML it was rendered from, which Generate does not return.',
				displayOptions: { show: { operation: ['generate'] } },
			},
			// One field per standard, so each lists only the profiles it accepts.
			// EXTENDED CTC FR is Factur-X only; the engine answers it on ZUGFeRD
			// with 422 PROFILE_STANDARD_MISMATCH.
			{
				displayName: 'Factur-X Profile',
				name: 'facturxProfile',
				type: 'options',
				required: true,
				options: [
					{ name: 'BASIC', value: 'basic' },
					{ name: 'BASIC WL', value: 'basicwl' },
					{ name: 'EN 16931', value: 'en16931' },
					{ name: 'EXTENDED', value: 'extended' },
					{ name: 'EXTENDED CTC FR', value: 'extended-ctc-fr' },
					{ name: 'MINIMUM', value: 'minimum' },
				],
				default: 'en16931',
				description: 'The Factur-X profile to apply. MINIMUM and BASIC WL carry no invoice lines.',
				displayOptions: { show: { operation: ['generate'], standard: ['facturx'] } },
			},
			{
				displayName: 'ZUGFeRD Profile',
				name: 'facturxProfile',
				type: 'options',
				required: true,
				options: [
					{ name: 'BASIC', value: 'basic' },
					{ name: 'BASIC WL', value: 'basicwl' },
					{ name: 'EN 16931', value: 'en16931' },
					{ name: 'EXTENDED', value: 'extended' },
					{ name: 'MINIMUM', value: 'minimum' },
				],
				default: 'en16931',
				description: 'The ZUGFeRD profile to apply. MINIMUM and BASIC WL carry no invoice lines.',
				displayOptions: { show: { operation: ['generate'], standard: ['zugferd'] } },
			},
			{
				displayName: 'Invoice (JSON)',
				name: 'invoice',
				type: 'json',
				default: DEFAULT_INVOICE,
				required: true,
				description:
					'The invoice object in beliq EN 16931 shape. Use only values the user or the source system supplied. When a required field is missing, ask for it instead of filling it in. The sample is an XRechnung example in EUR with a German seller: replace it with your own invoice data, above all before you generate e-SLOG, Facturae, FatturaPA or KSeF FA(3). KSeF FA(3) takes PLN and Polish parties only.',
				displayOptions: { show: { operation: ['generate'] } },
			},

			// ----- Raw document input (validate / parse / convert) -----
			{
				displayName: 'Input',
				name: 'inputSource',
				type: 'options',
				required: true,
				options: [
					{ name: 'Binary', value: 'binary' },
					{ name: 'Text', value: 'text' },
				],
				default: 'binary',
				description: 'Where to read the document from',
				displayOptions: { show: { operation: ['validate', 'parse', 'convert'] } },
			},
			{
				displayName: 'Input Binary Field',
				name: 'binaryPropertyName',
				type: 'string',
				default: 'data',
				required: true,
				description: 'Name of the binary field that contains the XML or PDF document',
				displayOptions: {
					show: { operation: ['validate', 'parse', 'convert'], inputSource: ['binary'] },
				},
			},
			{
				displayName: 'Input Text',
				name: 'inputText',
				type: 'string',
				typeOptions: { rows: 6 },
				default: '',
				required: true,
				description: 'The XML invoice as text',
				displayOptions: {
					show: { operation: ['validate', 'parse', 'convert'], inputSource: ['text'] },
				},
			},

			// ----- Convert -----
			// The API converts within the EN 16931 family only, so neither Target
			// Format nor Source Format (under Options) offers a national format.
			{
				displayName: 'Target Format',
				name: 'targetFormat',
				type: 'options',
				options: [
					{ name: 'CII', value: 'cii' },
					{ name: 'Factur-X', value: 'facturx' },
					{ name: 'Peppol BIS', value: 'peppol-bis' },
					{ name: 'UBL', value: 'ubl' },
					{ name: 'XRechnung', value: 'xrechnung' },
					{ name: 'ZUGFeRD', value: 'zugferd' },
				],
				default: 'ubl',
				required: true,
				description: 'The format to convert the document to',
				displayOptions: { show: { operation: ['convert'] } },
			},
			{
				displayName: 'Target Profile',
				name: 'targetProfile',
				type: 'options',
				required: true,
				options: [
					{ name: 'BASIC', value: 'basic' },
					{ name: 'BASIC WL', value: 'basicwl' },
					{ name: 'EN 16931', value: 'en16931' },
					{ name: 'EXTENDED', value: 'extended' },
					{ name: 'EXTENDED CTC FR', value: 'extended-ctc-fr' },
					{ name: 'MINIMUM', value: 'minimum' },
				],
				default: 'en16931',
				description:
					'The Factur-X or ZUGFeRD profile to label the target document with. Only the profile identifier is rewritten and the content is not adapted, so an invoice with lines converted to MINIMUM or BASIC WL fails that profile schema. An XML source comes back as CII XML; a PDF comes back only from a hybrid PDF source. The PDF is the one sent, with only its annotation flags normalised for PDF/A, when its embedded XML already is the target: that XML was checked and the PDF container was not. Otherwise it is that PDF re-wrapped around the converted XML, returned only after veraPDF passed it against PDF/A-3b. With a test key the PDF is watermarked last, after any veraPDF check. Detail: https://docs.beliq.eu/api-reference/convert/#a-pdf-sent-for-a-zugferd-or-factur-x-target',
				displayOptions: { show: { operation: ['convert'], targetFormat: ['facturx', 'zugferd'] } },
			},

			// ----- Output field (document-producing ops) -----
			{
				displayName: 'Put Output In Field',
				name: 'outputField',
				type: 'string',
				default: 'data',
				required: true,
				description: 'Name of the binary field to write the generated or converted document to',
				displayOptions: { show: { operation: ['generate', 'convert'] } },
			},

			// ----- Options, one collection per operation -----
			OPTIONS.generate,
			OPTIONS.validate,
			OPTIONS.parse,
			OPTIONS.convert,

		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let i = 0; i < items.length; i++) {
			try {
				const operation = this.getNodeParameter('operation', i) as BeliqOperation;
				const params: BeliqParams = { operation };
				const options = optionValues(
					operation,
					this.getNodeParameter('options', i, {}) as IDataObject,
				);

				if (operation === 'generate') {
					const target = resolveGenerateTarget(this.getNodeParameter('standard', i) as string);
					params.standard = target.standard;
					params.output = target.output ?? (this.getNodeParameter('output', i) as 'xml' | 'pdf');
					params.invoice = parseJson(this.getNodeParameter('invoice', i)) ?? {};
					params.verify = options.verify as boolean;
					if (target.profile) {
						params.profile = target.profile;
					} else if (target.standard === 'facturx' || target.standard === 'zugferd') {
						params.facturxProfile = this.getNodeParameter('facturxProfile', i, 'en16931') as string;
					}
				} else {
					// validate / parse / convert: resolve the raw document bytes.
					const inputSource = this.getNodeParameter('inputSource', i) as 'binary' | 'text';
					let buffer: Buffer;
					if (inputSource === 'binary') {
						const binaryPropertyName = this.getNodeParameter('binaryPropertyName', i) as string;
						this.helpers.assertBinaryData(i, binaryPropertyName);
						buffer = await this.helpers.getBinaryDataBuffer(i, binaryPropertyName);
					} else {
						buffer = Buffer.from(this.getNodeParameter('inputText', i) as string, 'utf8');
					}

					if (buffer.length === 0) {
						throw new NodeOperationError(this.getNode(), 'The input document is empty', {
							itemIndex: i,
						});
					}

					const selectedType = options.inputContentType as string;
					params.rawBody = buffer;
					params.rawContentType = selectedType === 'auto' ? sniffContentType(buffer) : selectedType;

					if (operation === 'validate') {
						params.validateFormat = options.validateFormat as string;
						params.franceCtc = options.franceCtc as boolean;
					} else if (operation === 'convert') {
						params.sourceFormat = options.sourceFormat as string;
						params.targetFormat = this.getNodeParameter('targetFormat', i) as string;
						params.dropFranceCtcOverlay = options.dropFranceCtcOverlay as boolean;
						if (params.targetFormat === 'facturx' || params.targetFormat === 'zugferd') {
							params.targetProfile = this.getNodeParameter('targetProfile', i, 'en16931') as string;
						}
					}
				}

				params.advanced = parseJson(options.advanced);

				const request = buildRequest(params);
				const response = await beliqApiRequest.call(this, request);
				const contentTypeHeader = String(response.headers['content-type'] ?? '').toLowerCase();

				if (request.outputKind === 'envelope') {
					// Generate: the document goes on as binary data, and the envelope's
					// other fields, `validationResult` among them, as the item's JSON.
					const { document, fields } = readGenerateEnvelope(response.body);
					if (!document) {
						returnData.push({ json: fields, pairedItem: { item: i } });
						continue;
					}
					const outputField = this.getNodeParameter('outputField', i, 'data') as string;
					const fileName = defaultFilename(operation, document.contentType.includes('pdf') ? 'pdf' : 'xml');
					returnData.push({
						json: {
							success: true,
							...fields,
							sizeBytes: document.bytes.length,
							schematronVersion: response.headers['x-schematron-version'] ?? undefined,
						},
						binary: {
							[outputField]: await this.helpers.prepareBinaryData(
								document.bytes,
								fileName,
								document.contentType,
							),
						},
						pairedItem: { item: i },
					});
					continue;
				}

				if (request.outputKind === 'json' || contentTypeHeader.includes('application/json')) {
					// JSON result (validate/parse), or a JSON answer where bytes were expected.
					const parsed = parseJsonBody(response.body);
					const data = (parsed.data as IDataObject) ?? parsed;
					returnData.push({ json: data, pairedItem: { item: i } });
					continue;
				}

				// Convert: the converted document as bytes, its audit trail in headers.
				const outputField = this.getNodeParameter('outputField', i, 'data') as string;
				const buffer = bodyToBuffer(response.body);
				const envelope = String(response.headers['x-output-envelope'] ?? '');
				const fileName = defaultFilename(operation, params.output, envelope);
				const mimeType =
					contentTypeHeader || (envelope === 'pdf' ? 'application/pdf' : 'application/xml');
				const binaryData = await this.helpers.prepareBinaryData(buffer, fileName, mimeType);

				const json: IDataObject = {
					success: true,
					contentType: mimeType,
					sizeBytes: buffer.length,
					sourceFormat: response.headers['x-source-format'],
					targetFormat: response.headers['x-target-format'],
					profileDetected: response.headers['x-profile-detected'] || undefined,
					lostElementsCount: Number(response.headers['x-lost-elements-count'] ?? 0),
					lostElements: parseLostElements(response.headers['x-lost-elements']),
					conversionTools: String(response.headers['x-conversion-tools'] ?? '')
						.split(',')
						.filter((t) => t.length > 0),
					outputEnvelope: envelope,
				};

				returnData.push({
					json,
					binary: { [outputField]: binaryData },
					pairedItem: { item: i },
				});
			} catch (error) {
				const apiMessage = extractApiErrorMessage(error);
				if (this.continueOnFail()) {
					returnData.push({
						json: { error: apiMessage ?? (error as Error).message },
						pairedItem: { item: i },
					});
					continue;
				}
				// The constructor hands an existing NodeOperationError back unchanged,
				// so its message and item index survive.
				if (error instanceof NodeOperationError) {
					throw new NodeOperationError(this.getNode(), error);
				}
				// n8n's request helper already wrapped it, and a re-wrap hands it back
				// unchanged, so the message and the item index are set on it first.
				if (error instanceof NodeApiError) {
					if (apiMessage) error.message = apiMessage;
					error.context.itemIndex = i;
					throw new NodeApiError(this.getNode(), error as unknown as JsonObject);
				}
				throw new NodeApiError(
					this.getNode(),
					error as JsonObject,
					apiMessage ? { message: apiMessage, itemIndex: i } : { itemIndex: i },
				);
			}
		}

		return [returnData];
	}
}

/** Parse the `x-lost-elements` header (a JSON array) defensively; never throw. */
function parseLostElements(header: unknown): unknown[] {
	if (typeof header !== 'string' || header.length === 0) return [];
	try {
		const parsed = JSON.parse(header) as unknown;
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}
