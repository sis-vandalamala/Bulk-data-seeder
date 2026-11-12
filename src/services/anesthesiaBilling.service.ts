import { getJson, postJson, describeApiError, type ApiLogEntry } from '../utils/api';
import { apiRoot, jsonHeaders } from './businessConfig';
import { getICDCode, updateCaseStatus } from './codingChargeEntry.service';
import { randomUUID } from 'crypto';

// Anesthesia Billing desktop workflow (captured from the SIS app, env 252779e2, org Anes_Bill010):
//   case created  -> Financial Clearance tracker (status Scheduled); every case is also listed in Clinical Documentation
//   "Verification Complete" -> POST AnesthesiaBilling/InsuranceTracker/SaveBulkInsuranceVerification (falls off Financial Clearance)
//   Clinical Documentation  -> POST CDMDocument/{caseId}: caseStatus 10 (Performed) + anesthesia/operative times, an
//                              Anesthesiologist/CRNA staff row and documentationComplete (falls off Clinical Documentation)
//   -> case appears in the Coding/Charge Entry tracker (CasesToCodeTracker)
//   Coding/Charge Entry (Ready for Bill + Done) -> POST CaseSummary/UpdateCaseSatus/{id} "11"
//                              -> POST CaseToChargeV2/SavePerformedProcedureV2/0 (case becomes Ready for Bill)
//   -> insured charges: Insurance Billing + Balance/Reconciliation; self-pay charges: Patient Statements
const DEPARTMENT_LOCK_TYPE = 16; // RecordLockType.Department_Information
const DEFAULT_DIAG_CODE = 'H44.001';
const DEFAULT_REGULAR_AMOUNT = 200; // same default amount the clinical charge entry uses

const getHeaders = (token: string) => ({ token, Accept: 'application/json' });

// Insured vs self-pay is decided by the case's procedures (as the tracker does), not by whether the patient has
// an insurance record: verifying a self-pay case through the insured list moved it to "Removed".
export async function verifyAnesthesiaCase(apiBaseUrl: string, token: string, caseSummaryId: number, logFn?: (e: ApiLogEntry) => void) {
	let insured = false;
	try {
		const info: any = await getJson(`${apiRoot(apiBaseUrl)}/CaseSummary/GetCaseInformation/${caseSummaryId}/false`, 20000, getHeaders(token), logFn);
		insured = Number(info && info.numberOfInsuranceProcedures) > 0;
	} catch (e) {
		throw new Error(`GetCaseInformation failed (needed to choose insured vs self-pay verification): ${describeApiError(e)}`);
	}
	const body = insured
		? { caseSummaryIds: [caseSummaryId], selfPayCaseSummaryIds: [] }
		: { caseSummaryIds: [], selfPayCaseSummaryIds: [caseSummaryId] };
	let res: any;
	try {
		res = await postJson(`${apiRoot(apiBaseUrl)}/AnesthesiaBilling/InsuranceTracker/SaveBulkInsuranceVerification`, body, 20000, jsonHeaders(token), logFn);
	} catch (e) {
		throw new Error(`SaveBulkInsuranceVerification failed: ${describeApiError(e)}`);
	}
	const ok = res && (Number(res.successful) > 0 || Number(res.alreadyCompleted) > 0);
	if (!ok) throw new Error(`Insurance verification was not completed for case ${caseSummaryId} (response: ${JSON.stringify(res)})`);
	return res;
}

// Anesthesiologist / CRNA of the org: the CDM staff row (needed for "Documentation Complete") and the charge's Anes/CRNA.
export type AnesthesiaProvider = { staffId: number; personId: number; roleId: number; roleGroup: number; roleName: string; fullName: string; isCrna: boolean };

export async function resolveAnesthesiaProvider(apiBaseUrl: string, token: string, logFn?: (e: ApiLogEntry) => void): Promise<AnesthesiaProvider | undefined> {
	const list: any = await getJson(`${apiRoot(apiBaseUrl)}/StaffList/GetStaffForOrganization/2/false`, 20000, getHeaders(token), logFn);
	const staff: any[] = Array.isArray(list) ? list : [];
	const pick = staff.find((s) => /anesthesiolog/i.test(String(s && s.roleName))) ?? staff.find((s) => /crna/i.test(String(s && s.roleName)));
	if (!pick) return undefined;
	const fullName = String(pick.fullName || [pick.firstName, pick.lastName].filter(Boolean).join(' ')).replace(/\s+/g, ' ').trim();
	return {
		staffId: Number(pick.staffId),
		personId: Number(pick.personId),
		roleId: Number(pick.roleId),
		roleGroup: Number(pick.roleGroup),
		roleName: String(pick.roleName),
		fullName,
		isCrna: /crna/i.test(String(pick.roleName)),
	};
}

export async function documentAnesthesiaCase(apiBaseUrl: string, token: string, caseSummaryId: number, organizationId: number | undefined, logFn?: (e: ApiLogEntry) => void, provider?: AnesthesiaProvider) {
	const api = apiRoot(apiBaseUrl);
	const headers = jsonHeaders(token);
	let doc: any;
	try {
		doc = await getJson(`${api}/CDMDocument/${caseSummaryId}`, 20000, getHeaders(token), logFn);
	} catch (e) {
		throw new Error(`GET CDMDocument failed: ${describeApiError(e)}`);
	}
	if (!doc || typeof doc !== 'object') throw new Error(`CDMDocument for case ${caseSummaryId} is empty`);
	const start = new Date(doc.dateOfService || Date.now());
	if (Number.isNaN(start.getTime())) throw new Error(`CDMDocument has an invalid dateOfService (${doc.dateOfService})`);
	const at = (min: number) => new Date(start.getTime() + min * 60000);
	const iso = (d: Date) => d.toISOString();
	const hhmm = (d: Date) => d.toISOString().slice(11, 16);
	// anesthesia 0..30 min, operative 5..25 min after the scheduled start
	const opStart = at(5), opEnd = at(25), anesEnd = at(30);
	doc.generalInfo = Object.assign({}, doc.generalInfo || {}, { caseStatus: 10 });
	doc.admitInfo = doc.admitInfo || { admitSource: '1; Non-Health Care Facility Point of Origin', admitType: '3; Elective', areaOfCareInformationId: -1 };
	doc.dischargeInfo = { dischargeStatus: 1, dischargeDate: iso(anesEnd), patientHandoffId: -1 };
	// keep the ids of rows that already exist (a re-documented case), otherwise the API answers 409 Duplicate Key Conflict
	const existingTimes: any[] = Array.isArray(doc.areaOfCareTimes) ? doc.areaOfCareTimes : [];
	const existingOp = existingTimes.find((t: any) => Number(t && t.moduleId) === 1030);
	doc.areaOfCareTimes = existingTimes.filter((t: any) => t && Number(t.moduleId) !== 1030).concat([Object.assign({}, existingOp || {}, {
		sort: 5, moduleId: 1030, moduleName: 'Operative',
		beginTime: iso(opStart), endTime: iso(opEnd), caseStartTime: hhmm(opStart), caseEndTime: hhmm(opEnd),
		areaOfCareInformationId: existingOp && Number(existingOp.areaOfCareInformationId) > 0 ? existingOp.areaOfCareInformationId : -1,
		isDifferentDate: false, procedureAdditionalTimes: (existingOp && existingOp.procedureAdditionalTimes) || [],
		anesStartTime: iso(start), anesStopTime: iso(anesEnd),
	})]);

	// the app holds a department lock on every case module while documenting
	let modules: any[] = [];
	try {
		const mods: any = await getJson(`${api}/Module/GetModulesBycaseId/${caseSummaryId}/false?organisationId=${organizationId ?? ''}`, 20000, getHeaders(token), logFn);
		modules = Array.isArray(mods) ? mods : [];
	} catch (e) { modules = []; }
	const moduleIds = modules.map((m: any) => Number(m.moduleId)).filter((n: number) => n > 0);

	// "Discharge/Documentation Complete" is only allowed once an Anesthesiologist/CRNA is on the Anesthesia department
	// staff list; with it the case falls off the Clinical Documentation tracker (without it, it stays listed there).
	const anesModule = modules.find((m: any) => /anesth/i.test(String(m.moduleName || m.itemName)));
	let documentationComplete = false;
	if (provider && anesModule) {
		const existing = Array.isArray(doc.staffTimes) ? doc.staffTimes : [];
		const hasProvider = existing.some((s: any) => Number(s && s.roleGroup) >= 6 && Number(s.departmentId) === Number(anesModule.moduleId));
		doc.staffTimes = hasProvider ? existing : existing.concat([{
			areaOfCareStaffId: -1,
			areaOfCareStaffEntryId: -1,
			departmentId: Number(anesModule.moduleId),
			departmentName: String(anesModule.moduleName || anesModule.itemName),
			staffId: provider.staffId,
			personId: provider.personId,
			roleId: provider.roleId,
			roleGroup: provider.roleGroup,
			roleName: provider.roleName,
			staffName: provider.fullName,
			inTime: iso(start),
			outTime: iso(anesEnd),
			isEditable: false,
		}]);
		documentationComplete = true;
	}
	doc.documentationComplete = documentationComplete;

	const locked: number[] = [];
	try {
		for (const moduleId of moduleIds) {
			const r = await postJson(`${api}/Security/RecordLock/RequestLock`, { caseSummaryId, recordLockTypeId: DEPARTMENT_LOCK_TYPE, moduleId }, 15000, headers, logFn);
			if (r) throw new Error(`Case ${caseSummaryId} module ${moduleId} is locked by ${r.staffName ? String(r.staffName).replace(/\s+/g, ' ').trim() : 'another user'}`);
			locked.push(moduleId);
		}
		try {
			await postJson(`${api}/CDMDocument/${caseSummaryId}`, doc, 30000, headers, logFn);
		} catch (e) {
			throw new Error(`Save CDMDocument (Performed) failed: ${describeApiError(e)}`);
		}
		return { documentationComplete };
	} finally {
		for (const moduleId of locked) {
			try { await postJson(`${api}/Security/RecordLock/ReleaseLock`, { caseSummaryId, recordLockTypeId: DEPARTMENT_LOCK_TYPE, moduleId }, 15000, headers, logFn); } catch (e) {}
		}
	}
}

// ---------------------------------------------------------------------------
// Coding/Charge Entry (combined) — mirrors the Anes Billing "Coding/Charge Entry" screen:
// add the scheduled (mapped) anesthesia procedures to Performed, Anes/CRNA + diagnosis, the revenue formula
// calculates units and amount, Ready for Bill = Yes, Done.
// ---------------------------------------------------------------------------
export type AnesPeriodBatch = { periodId: number; periodName?: string; batchId: number; batchDescription?: string };
export type AnesChargeOptions = {
	periodBatch: AnesPeriodBatch;
	provider: AnesthesiaProvider;
	patientId?: number;
	diagnosisCode?: string;
	// amounts entered in the UI per CPT (cptProcedureId or code) — used for procedures without an anesthesia CPT
	cptAmounts?: Record<string, number>;
	logFn?: (e: ApiLogEntry) => void;
};

// Same rounding the app uses (InsuranceContractEvaluationService.customRound): 1 truncated, 2 modular (ceil), 4 flat rate (ceil to integer), 3/other standard
function customRound(value: number, roundingType: number, decimalPlaces = 0) {
	if (typeof value !== 'number' || Number.isNaN(value)) return 0;
	const factor = Math.pow(10, decimalPlaces);
	switch (roundingType) {
		case 1: return Math.trunc(value * factor) / factor;
		case 2: return Math.ceil(value * factor) / factor;
		case 4: return Math.ceil(value);
		default: return Math.round(value * factor) / factor;
	}
}
const round2 = (n: number) => (n !== 0 ? Math.round(n * 100) / 100 : 0);

// calculateAnesthesiaBillingAmount() of the app: base (ASA/CMS + risk) units and time units priced by the revenue formula
export function calculateAnesthesiaCharge(baseUnits: number, riskUnits: number, durationMinutes: number, formula: any) {
	const totalBaseUnits = (Number(baseUnits) || 0) + (Number(riskUnits) || 0);
	const duration = durationMinutes > 0 ? durationMinutes : 0;
	const interval = Number(formula.timeIntervalInMinutes) || 15;
	const roundingType = Number(formula.rounding);
	const blank = formula.numberOfDecimalPlaces === null || formula.numberOfDecimalPlaces === undefined || formula.numberOfDecimalPlaces === '';
	const parsed = Number(formula.numberOfDecimalPlaces);
	const decimalPlaces = blank ? (roundingType === 2 ? 0 : 2) : (Number.isFinite(parsed) ? parsed : 2);
	const timeUnits = customRound(duration / interval, roundingType, decimalPlaces);
	let amount = round2(totalBaseUnits * (Number(formula.chargePerBaseUnits) || 0) + timeUnits * (Number(formula.chargePerTimeUnits) || 0));
	if (typeof formula.maximumCharge === 'number' && amount > formula.maximumCharge) amount = formula.maximumCharge;
	else if (typeof formula.minimumCharge === 'number' && amount < formula.minimumCharge) amount = formula.minimumCharge;
	const totalUnits = Number((totalBaseUnits + timeUnits).toFixed(Math.max(decimalPlaces, 0)));
	return { baseUnits: totalBaseUnits, timeUnits, totalUnits, amount, duration };
}

export async function codeChargeAnesthesiaCase(apiBaseUrl: string, token: string, caseSummaryId: number, opts: AnesChargeOptions) {
	const api = apiRoot(apiBaseUrl);
	const { logFn, provider } = opts;
	const g = (rel: string) => getJson(`${api}/${rel}`, 30000, getHeaders(token), logFn);
	const step = async <T>(label: string, f: () => Promise<T>): Promise<T> => {
		try { return await f(); } catch (e) { throw new Error(`${label} failed: ${describeApiError(e)}`); }
	};

	const scheduled: any[] = await step('GetScheduledProcedures', () => g(`ScheduledCaseProcedure/GetScheduledProcedures/${caseSummaryId}/true`));
	if (!Array.isArray(scheduled) || !scheduled.length) throw new Error(`Case ${caseSummaryId} has no scheduled procedures to code (is it Performed?)`);
	// A procedure with an anesthesia CPT (status "Anesthesia" or mapped to one) is priced by the revenue formula. One without
	// is still allowed: the app asks "No Mapped Anesthesia Code — add a mapped anesthesia procedure?", and answering No
	// adds it as a regular charge (typed amount, 1 unit, fee schedule revenue code) — that is what the seeder does too.
	const isMapped = (sp: any) => !!(sp && sp.feeScheduleItem && (sp.feeScheduleItem.status === 'Anesthesia' || Number(sp.mappedAnesthesiaFeeScheduleId) > 0));
	const anyMapped = scheduled.some(isMapped);
	const details: any = await step('CDM CaseDetailsInfo', () => g(`CDMDocument/AnesthesiaBilling/CaseDetailsInfo/${caseSummaryId}`));
	const caseInfo: any = await g(`CaseSummary/GetCaseInformation/${caseSummaryId}/false`).catch(() => null);
	const casePatientId: number | undefined = caseInfo && Number(caseInfo.patientId) > 0 ? Number(caseInfo.patientId) : undefined;
	let activeFormulas: any[] = [];
	let defaults: any[] = [];
	if (anyMapped) {
		const formulas: any[] = await step('Anesthesia revenue formula list', () => g('AnesthesiaBilling/AnesthesiaFormula/List/Revenue/false'));
		activeFormulas = (Array.isArray(formulas) ? formulas : []).filter((f) => f && f.activeTf !== false);
		const feeScheduleIds = [...new Set(scheduled.filter(isMapped).map((sp) => Number(sp.mappedAnesthesiaFeeScheduleId || sp.feeScheduleId)))];
		defaults = await step('InsurancePlanDefaultFormula', () => postJson(`${api}/AnesthesiaBilling/AnesthesiaFormula/InsurancePlanDefaultFormula/Get/${caseSummaryId}`, feeScheduleIds, 30000, jsonHeaders(token), logFn));
	}
	// regular (unmapped) charge amount: amount entered in the UI for the CPT -> fee schedule amount -> default
	const regularAmount = (sp: any) => {
		const m = opts.cptAmounts || {};
		const keys = [sp.cptProcedureId, sp.cptCode, sp.feeScheduleItem && sp.feeScheduleItem.cptProcedure && sp.feeScheduleItem.cptProcedure.cptCode].filter((k) => k !== undefined && k !== null).map(String);
		for (const k of keys) { const v = Number(m[k]); if (v > 0) return round2(v); }
		const fsAmount = Number(sp.feeScheduleItem && sp.feeScheduleItem.amount);
		return fsAmount > 0 ? round2(fsAmount) : DEFAULT_REGULAR_AMOUNT;
	};
	const caseInsurances: any[] = await step('GetCaseInsurancesforCE', () => g(`CaseToCharge/GetCaseInsurancesforCE/${caseSummaryId}`));
	const periods: any[] = await step('GetPeriodBatch', () => g('PeriodBatch/GetPeriodBatch/false'));

	const pb = opts.periodBatch;
	const period = (Array.isArray(periods) ? periods : []).find((p) => Number(p.periodId) === Number(pb.periodId));
	const batch = period && Array.isArray(period.batches) ? period.batches.find((b: any) => Number(b.batchId) === Number(pb.batchId)) : undefined;
	const periodObj = period ? Object.assign({}, period) : { periodId: pb.periodId, periodName: pb.periodName };
	const batchObj = batch ? Object.assign({}, batch, { value: batch.batchId, label: batch.batchDescription }) : { batchId: pb.batchId, periodId: pb.periodId, batchDescription: pb.batchDescription, value: pb.batchId, label: pb.batchDescription };
	const batchDescription = (batch && batch.batchDescription) || pb.batchDescription || '';

	let diagnosis: any = null;
	const diagCode = opts.diagnosisCode || DEFAULT_DIAG_CODE;
	try {
		const icd: any = await getICDCode(apiBaseUrl, diagCode, token, logFn);
		const arr = Array.isArray(icd) ? icd : JSON.parse(String(icd || '[]'));
		diagnosis = arr.find((d: any) => String(d.icdCode) === diagCode) || arr[0] || null;
	} catch (e) { diagnosis = null; }
	if (!diagnosis) throw new Error(`Diagnosis code ${diagCode} was not found (ICDCodeClassification), and Anes charges require a diagnosis.`);
	const diagnosisList = [{ diagnosisId: diagnosis.icdCodeId, sortOrder: 0, dictionaryItem: { onlyClinical: true, id: diagnosis.icdCodeId, quickCode: diagnosis.icdCode, value: diagnosis.icdCodeDescription } }];

	const primary = (Array.isArray(caseInsurances) ? caseInsurances : [])
		.filter((ci) => ci && ci.patientInsurance && Number(ci.patientInsurance.patientInsuranceId) > 0)
		.sort((a, b) => Number(a.sortOrder) - Number(b.sortOrder))[0];
	const durationMinutes = Number(details && details.durationMinutes) || 0;
	const riskUnits = Number(details && details.riskUnits) || 0;

	const items = scheduled.map((sp, idx) => {
		// The app sends mappedAnesthesiaProcedure as "" when the item has no anesthesia CPT; null makes
		// SavePerformedProcedureV2 fail with "The charge with CPT® ... was not saved because of an unexpected error."
		const fsItem = Object.assign({}, sp.feeScheduleItem || {}, { mappedAnesthesiaProcedure: (sp.feeScheduleItem && sp.feeScheduleItem.mappedAnesthesiaProcedure) || '' });
		const mapped = isMapped(sp);
		const anesFeeScheduleId = Number(sp.mappedAnesthesiaFeeScheduleId || sp.feeScheduleId);
		// insured when the procedure is not self-pay and the case has an insurance to bill
		const insured = !sp.selfPay && !!primary;
		let formula: any;
		let asaCmsUnits: number | null = null;
		let calc: { baseUnits: number; timeUnits: number; totalUnits: number; amount: number; duration: number };
		if (mapped) {
			const def = (Array.isArray(defaults) ? defaults : []).find((d) => Number(d.feeScheduleId) === anesFeeScheduleId) || {};
			const insDef = insured && Array.isArray(def.insuranceDefaultFormulaInfoItem)
				? def.insuranceDefaultFormulaInfoItem.find((x: any) => Number(x.patientInsuranceId) === Number(primary.patientInsurance.patientInsuranceId))
				: undefined;
			const facDef = def.anesthesiaDefaultFormulaInfoItem || {};
			const formulaIdOf = (x: any) => (x ? (provider.isCrna ? x.crnaFormulaId : x.anesthesiologistFormulaId) : undefined);
			const formulaId = formulaIdOf(insDef) ?? formulaIdOf(facDef);
			formula = activeFormulas.find((f) => Number(f.anesthesiaFormulaId) === Number(formulaId)) ?? activeFormulas[0];
			if (!formula) throw new Error(`Procedure ${sp.cptCode} has an anesthesia CPT but no active anesthesia revenue formula is configured for this org (Application Settings > Anesthesia Billing > Anesthesia Formula), so its amount cannot be calculated.`);
			const unitsType = Number((insDef && insDef.unitsType) ?? facDef.unitsType ?? 1);
			asaCmsUnits = Number(sp.asacmsUnits ?? (unitsType === 2 ? (facDef.cmsBaseUnits ?? fsItem.cmsBaseUnits) : (facDef.asaBaseUnits ?? fsItem.asaBaseUnits)) ?? 0) || 0;
			calc = calculateAnesthesiaCharge(asaCmsUnits, riskUnits, durationMinutes, formula);
		} else {
			const amount = regularAmount(sp);
			calc = { baseUnits: 0, timeUnits: 0, totalUnits: 1, amount, duration: durationMinutes };
		}
		const chargeDetails = {
			balance: calc.amount,
			chargeEntryLevelTransactionsAmount: 0,
			deductibleAmount: 0,
			coInsuranceAmount: 0,
			coPaymentAmount: 0,
			// Generate Bill: insured charges must generate a claim to reach Insurance Billing (same as clinical charge entry)
			generateBill: insured,
			generateBillStateModified: insured,
			isClaimForwardedToBeBilled: false,
			actualBalance: 0,
			selfPay: !insured,
			workersCompensation: false,
			typeOfBill: fsItem.typeOfBill,
			revenueCodeId: fsItem.revenueCodeId,
		};
		const transaction = () => ({
			amount: calc.amount,
			isDeleted: false,
			isEdited: false,
			isEditActive: false,
			lastModifiedAmount: 0,
			lastSavedAmountFromDB: 0,
			isHidden: false,
			inventoryConfigPricingApplied: false,
			adjustmentTakenTf: true,
			chargeDetails: Object.assign({}, chargeDetails),
			transactionTypeId: 1,
			batchId: pb.batchId,
			batch: batchObj,
			period: periodObj,
			periodId: pb.periodId,
			batchDescription,
			batchIsActive: true,
		});
		const item: any = {
			unableToCode: false,
			panelCollapsed: true,
			diagnosisList,
			primaryInsurancesList: primary ? [{ patientInsuranceId: primary.patientInsurance.patientInsuranceId, displayName: [primary.patientInsurance.carrier, primary.patientInsurance.planName].filter(Boolean).join(', ') }] : [],
			secondaryInsurancesList: [],
			tertiaryInsurancesList: [],
			correctionTransactionCodes: [],
			transactionCorrectionStatus: { isSelfPayCorrectionsRequired: false, insuranceCorrectionStatuses: [], isCptOrHcpcsCodeCorrectionsRequired: false, isRevenueCodeCorrectionsRequired: false, isSupplyAmountCorrectionsRequired: false },
			// a regular charge's amount is typed in, which the app flags as a changed amount
			controlsModifiedInEditChargeMode: !mapped,
			fullChargeCorrectionRequired: false,
			generateBillStateModified: insured,
			performedCaseSupply: {},
			isReadOnlyPeriodBatch: false,
			resetClosedPeriodBatch: false,
			isNewProcedureAdded: true,
			isAmountChanged: !mapped,
			insuranceModification: 0,
			guarantorModification: 0,
			isGCode: false,
			isCombinedCodingChargeEntry: true,
			isCorrected: false,
			diagnosisCodesRemoved: false,
			fieldsMissingMessage: '',
			isWriteOffCorrectionRequired: false,
			caseSummaryId,
			caseProcedureId: sp.caseProcedureId,
			cptProcedureId: sp.cptProcedureId,
			cptCode: sp.cptCode,
			cptProcedureDescription: sp.cptDescription ?? sp.procedureDescription,
			providerId: provider.personId,
			physicianName: provider.fullName,
			referingProviderId: null,
			referingProviderName: '',
			feeScheduleId: mapped ? anesFeeScheduleId : Number(sp.feeScheduleId),
			generateBill: insured ? true : (sp.generateBill !== false),
			selfPay: !insured,
			feeScheduleItem: fsItem,
			units: calc.totalUnits,
			performedCaseItemTypeId: 0,
			mappedAnesthesiaCptBillingInfo: mapped ? {
				caseSummaryId,
				caseProcedureId: sp.caseProcedureId,
				mappedAnesthesiaFeeScheduleId: anesFeeScheduleId,
				mappedAnesthesiaCptDesc: sp.mappedAnesthesiaCPTDescription ?? `${sp.cptCode}; ${sp.cptDescription ?? ''}`,
				asaCmsUnits,
				revenueFormulaId: formula.anesthesiaFormulaId,
				surgicalCptProcedureId: sp.surgicalCptProcedureId ?? null,
				surgicalFeeScheduleId: sp.surgicalFeeScheduleId ?? null,
				surgicalProcedureDescription: sp.surgicalProcedureDescription ?? null,
				isPhysicianManuallyUpdated: true,
				isAmountManuallyAdjusted: false,
				isUnitsManuallyUpdated: false,
				isFormulaManuallyUpdated: false,
				chargePerBaseUnits: formula.chargePerBaseUnits,
				chargePerTimeUnits: formula.chargePerTimeUnits,
				timeIntervalInMinutes: formula.timeIntervalInMinutes,
				maximumCharge: formula.maximumCharge ?? null,
				minimumCharge: formula.minimumCharge ?? null,
				rounding: formula.rounding,
				numberOfDecimalPlaces: formula.numberOfDecimalPlaces ?? 0,
				riskUnits,
				timeUnits: calc.timeUnits,
				totalUnits: calc.totalUnits,
				amount: calc.amount,
				duration: calc.duration,
			} : {
				// what the app sends after "No Mapped Anesthesia Code" -> No
				caseSummaryId,
				caseProcedureId: sp.caseProcedureId,
				mappedAnesthesiaFeeScheduleId: null,
				mappedAnesthesiaCptDesc: '',
				asaCmsUnits: null,
				surgicalCptProcedureId: null,
				surgicalFeeScheduleId: null,
				surgicalProcedureDescription: null,
			},
			chargeEntryPatientInsMap: insured ? [{ patientInsuranceId: primary.patientInsurance.patientInsuranceId, sortOrder: 0, canBillGenerated: false }] : [],
			sortorder: idx,
			transactionList: [transaction()],
			chargeTransaction: transaction(),
			writeOffList: [],
			debitList: [],
			chargeTransactionIndex: 0,
			batchName: batchDescription,
			batch: batchObj,
			allowedAmount: null,
			contractProcedureId: null,
			contractId: -1,
			patientId: opts.patientId ?? casePatientId ?? (primary && primary.patientInsurance.patientId),
			guid: randomUUID(),
			isVisitedItem: true,
			primaryGuarantorId: -1,
			periodBatch: periodObj,
			workersCompensation: false,
			eventSource: 'ReadyForBillBtn',
			chargeAutoCorrected: false,
		};
		if (insured) item.primaryInsuranceId = primary.patientInsurance.patientInsuranceId;
		return item;
	});

	// Done with Ready for Bill = Yes: the app moves the case to Ready to Charge, then saves the charges
	await step('UpdateCaseStatus(11 Ready to Charge)', () => updateCaseStatus(apiBaseUrl, String(caseSummaryId), '11', token, logFn));
	const res: any = await step('SavePerformedProcedureV2', () => postJson(`${api}/CaseToChargeV2/SavePerformedProcedureV2/0`, items, 60000, jsonHeaders(token), logFn));
	// errorMessages do not always mean the charge was lost: for some procedures (e.g. J2995 in Anes_Bill010) the API answers
	// "The charge with CPT® ... was not saved because of an unexpected error." — the app gets the same message — yet the
	// charge is posted and the case is Ready for Bill. The caller decides from the resulting case status.
	const errors: string[] = res && Array.isArray(res.errorMessages) ? res.errorMessages.filter(Boolean).map(String) : [];
	return {
		errors,
		insured: items.some((i) => !i.selfPay),
		totalAmount: round2(items.reduce((s, i) => s + Number(i.chargeTransaction.amount || 0), 0)),
		response: res,
	};
}

export async function getAnesthesiaCaseStatus(apiBaseUrl: string, token: string, caseSummaryId: number, logFn?: (e: ApiLogEntry) => void): Promise<string | undefined> {
	const info: any = await getJson(`${apiRoot(apiBaseUrl)}/CaseSummary/GetCaseInformation/${caseSummaryId}/false`, 20000, getHeaders(token), logFn);
	return info && info.caseStatus ? String(info.caseStatus) : undefined;
}

export default { verifyAnesthesiaCase, documentAnesthesiaCase, codeChargeAnesthesiaCase, resolveAnesthesiaProvider };

