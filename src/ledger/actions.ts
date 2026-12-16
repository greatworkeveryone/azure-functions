import type { LedgerSubjectType } from "./types";

export interface ActionDefinition {
  /** When true, an entry without `attributedTo` is refused: the decision rests
   *  on a named second person's say-so. */
  attributionRequired?: boolean;
  /** Shown by default in Decisions & exceptions ("exceptions only"). */
  exception: boolean;
  /** A missing or blank reason is refused. */
  reasonRequired: boolean;
  subjects: readonly LedgerSubjectType[] | "any";
}

// Every decision code, `domain.verb`. Each package adds its codes in its own
// block so parallel branches don't collide. Packages still to add theirs:
// WP26b (billing holds), WP29b (billing runs), WP60–WP62 (comms).
export const LEDGER_ACTIONS = {
  // Refusals, any subject (WP19b)
  denied: { exception: true, reasonRequired: false, subjects: "any" },
  sod_blocked: { exception: true, reasonRequired: false, subjects: "any" },

  // Quote, invoice, purchase order and payment decisions (WP19b). Mirrors of
  // decisions Floorplan already made. The ones that undo, remove or change a
  // money record, and a request that failed to go out, are exceptions, because
  // they are what an audit looks for first. None demands a reason: the
  // endpoints don't ask for one yet (LAUNCH-READINESS WP42).
  "invoice.approval_reset": { exception: true, reasonRequired: false, subjects: ["invoice"] },
  "invoice.approve": { exception: false, reasonRequired: false, subjects: ["invoice"] },
  "invoice.delete": { exception: true, reasonRequired: false, subjects: ["invoice"] },
  "invoice.director_approve": { exception: false, reasonRequired: false, subjects: ["invoice"] },
  // J6: a director declining an invoice that waited on them. rejectJobInvoice
  // refuses it without a reason (moneyRules.declineReasonRefusal), as rejectQuote
  // does for quote.director_reject; the registry keeps money codes reason-free.
  "invoice.director_reject": { exception: false, reasonRequired: false, subjects: ["invoice"] },
  "invoice.director_request_failed": { exception: true, reasonRequired: false, subjects: ["invoice"] },
  "invoice.director_request_sent": { exception: false, reasonRequired: false, subjects: ["invoice"] },
  "invoice.myob_created": { exception: false, reasonRequired: false, subjects: ["invoice"] },
  "invoice.reject": { exception: false, reasonRequired: false, subjects: ["invoice"] },
  "invoice.undo_director_approve": { exception: true, reasonRequired: false, subjects: ["invoice"] },
  "invoice.unmark_myob_created": { exception: true, reasonRequired: false, subjects: ["invoice"] },
  "payment.amount_change": { exception: true, reasonRequired: false, subjects: ["payment"] },
  "payment.create": { exception: false, reasonRequired: false, subjects: ["payment"] },
  "payment.myob_applied": { exception: false, reasonRequired: false, subjects: ["payment"] },
  "po.complete": { exception: false, reasonRequired: false, subjects: ["purchase_order"] },
  "po.create": { exception: false, reasonRequired: false, subjects: ["purchase_order"] },
  "po.delete": { exception: true, reasonRequired: false, subjects: ["purchase_order"] },
  "po.markers_reset": { exception: true, reasonRequired: false, subjects: ["purchase_order"] },
  "po.myob_created": { exception: false, reasonRequired: false, subjects: ["purchase_order"] },
  "po.send": { exception: false, reasonRequired: false, subjects: ["purchase_order"] },
  "po.uncomplete": { exception: true, reasonRequired: false, subjects: ["purchase_order"] },
  "po.unmark_myob_created": { exception: true, reasonRequired: false, subjects: ["purchase_order"] },
  "quote.approval_reset": { exception: true, reasonRequired: false, subjects: ["quote"] },
  "quote.approve": { exception: false, reasonRequired: false, subjects: ["quote"] },
  "quote.complete": { exception: false, reasonRequired: false, subjects: ["quote"] },
  "quote.delete": { exception: true, reasonRequired: false, subjects: ["quote"] },
  "quote.director_approve": { exception: false, reasonRequired: false, subjects: ["quote"] },
  "quote.director_reject": { exception: false, reasonRequired: false, subjects: ["quote"] },
  "quote.director_request_failed": { exception: true, reasonRequired: false, subjects: ["quote"] },
  "quote.director_request_sent": { exception: false, reasonRequired: false, subjects: ["quote"] },
  "quote.reject": { exception: false, reasonRequired: false, subjects: ["quote"] },
  "quote.unapprove": { exception: true, reasonRequired: false, subjects: ["quote"] },
  "quote.uncomplete": { exception: true, reasonRequired: false, subjects: ["quote"] },

  // Marking a payment paid (beta sprint J3) is recorded in Floorplan only: a
  // MYOB write is its own explicit action (decision 12). The approval and
  // marker resets above also cover a payee change since J3.
  "payment.mark_paid": { exception: false, reasonRequired: false, subjects: ["payment"] },
  // Decision 18: an outgoing (on-charge) invoice raised on a job already Done
  // is allowed without a reopen, and recorded so the audit can find it.
  "invoice.raised_after_close": { exception: true, reasonRequired: false, subjects: ["invoice"] },

  // Job lifecycle decisions (beta sprint J2). Done is final: reopening one is
  // a manager's exception with a reason. The MYOB read-back closing a job
  // whose invoices are all paid is a system decision.
  "job.invoices_paid": { exception: false, reasonRequired: false, subjects: ["job"] },
  "job.reopen": { exception: true, reasonRequired: true, subjects: ["job"] },
  // REV-02: a manager puts a job where its own records say it is, after an
  // event was lost. An exception, with a reason; before and after carry the
  // status, the facts the target was worked out from ride in `after`.
  "job.status_recomputed": { exception: true, reasonRequired: true, subjects: ["job"] },
  // REV-04: archiving takes a job out of every list, so it carries a reason.
  "job.archive": { exception: true, reasonRequired: true, subjects: ["job"] },
  // Money-record files (D5): a file taken off a quote, purchase order or
  // invoice. The subject is the record; `before` names the file. An exception,
  // like the other removals from a money record.
  "attachment.detach": { exception: true, reasonRequired: false, subjects: ["invoice", "purchase_order", "quote"] },
  // A job file deleted outright (audit 2026-10-23): the row and, when the row
  // owns it, the blob are gone, so the ledger keeps the name. Files with no job
  // (legacy work-request intake) have no subject here and are not ledgered.
  "attachment.delete": { exception: true, reasonRequired: false, subjects: ["job"] },
  // A file removed from a job or work request is archived, never deleted (DL-6); restore puts it back.
  "attachment.archive": { exception: true, reasonRequired: false, subjects: ["attachment", "job", "work_request"] },
  "attachment.restore": { exception: false, reasonRequired: false, subjects: ["attachment", "job", "work_request"] },

  // Role, limit and attribution decisions (WP19b)
  "approval_limit.change": { exception: true, reasonRequired: false, subjects: ["approval_limit"] },
  "quote.approve_attributed": {
    attributionRequired: true,
    exception: false,
    reasonRequired: false,
    subjects: ["quote"],
  },
  // Raised later by the manager who was named (WP20).
  "quote.attribution_disputed": { exception: true, reasonRequired: true, subjects: ["quote"] },
  "user.role_change": { exception: true, reasonRequired: false, subjects: ["app_user"] },
  // SECA-02 / D5: a grant of director, cfo or admin waits for a second person (migration 195).
  "user.role_grant_requested": { exception: true, reasonRequired: false, subjects: ["app_user"] },
  "user.role_grant_confirmed": { exception: true, reasonRequired: false, subjects: ["app_user"] },
  "user.role_grant_declined": { exception: true, reasonRequired: false, subjects: ["app_user"] },
  "user.role_grant_withdrawn": { exception: true, reasonRequired: false, subjects: ["app_user"] },
  // Deactivating or reactivating an account changes who can sign in, so it is recorded like a role change.
  "user.activation_change": { exception: true, reasonRequired: false, subjects: ["app_user"] },
  // R13 variance margin and the Admin facts beside the limits (WP43a-2). A rise
  // within the margin rests on a named manager and needs the editor's rationale;
  // the manager's dispute and a director's override of the check (decision 17)
  // are exceptions with their reason. The subject is the purchase order, or the
  // incoming invoice when one is approved above the approved quote.
  "approval_fact.change": { exception: true, reasonRequired: false, subjects: ["approval_limit"] },
  "po.variance_director_override": { exception: true, reasonRequired: true, subjects: ["purchase_order", "invoice"] },
  "po.variance_disputed": { exception: true, reasonRequired: true, subjects: ["purchase_order", "invoice"] },
  "po.variance_within_tolerance": {
    attributionRequired: true,
    exception: false,
    reasonRequired: true,
    subjects: ["purchase_order", "invoice"],
  },

  // Register and schedule writes (WP23a, WP23b)
  "occupancy.reassign": { exception: true, reasonRequired: true, subjects: ["occupancy"] },
  // Areas and car parks are archived, never deleted (D10). Each needs a reason.
  "occupancy.archive": { exception: true, reasonRequired: true, subjects: ["occupancy"] },
  "occupancy.unarchive": { exception: true, reasonRequired: true, subjects: ["occupancy"] },
  // Services agreed with a tenant (UX2). Edits are ledgered; archive and restore need a reason.
  "agreed_service.create": { exception: false, reasonRequired: false, subjects: ["agreed_service"] },
  "agreed_service.edit": { exception: false, reasonRequired: false, subjects: ["agreed_service"] },
  "agreed_service.archive": { exception: true, reasonRequired: true, subjects: ["agreed_service"] },
  "agreed_service.unarchive": { exception: true, reasonRequired: true, subjects: ["agreed_service"] },
  // An asset edit keeps the old values in `before` (DL-5).
  "asset.update": { exception: false, reasonRequired: false, subjects: ["asset"] },
  // A bay added or edited on the carpark routes (BL-1): the edit keeps the old values in `before`.
  "carpark.create": { exception: false, reasonRequired: false, subjects: ["carpark"] },
  "carpark.update": { exception: false, reasonRequired: false, subjects: ["carpark"] },
  "carpark.archive": { exception: true, reasonRequired: true, subjects: ["carpark"] },
  "carpark.unarchive": { exception: true, reasonRequired: true, subjects: ["carpark"] },
  // A tenancy's notes are archived, never deleted (D11). Each needs a reason.
  "tenancy_note.archive": { exception: true, reasonRequired: true, subjects: ["tenancy_note"] },
  "tenancy_note.unarchive": { exception: true, reasonRequired: true, subjects: ["tenancy_note"] },
  "schedule.manual_edit": {
    exception: false,
    reasonRequired: false,
    subjects: ["carpark_group", "incentive", "misc_fee", "rate_step"],
  },
  "schedule.recompute_next_review": { exception: false, reasonRequired: false, subjects: ["tenancy"] },
  "schedule.terms_edit": { exception: false, reasonRequired: false, subjects: ["tenancy"] },

  // A point taken off a draft inspection (UX review N3). The subject is the
  // inspection; `before` holds the point's text and its photo records so it can be
  // put back by hand. Routine mid-inspection work, so not an exception.
  "inspection.point_removed": { exception: false, reasonRequired: false, subjects: ["inspection"] },

  // A single photo taken off a point (UX fix round 2, B2). `before` holds the point, the attachment id,
  // blobName, fileName and who uploaded it and when. The file itself stays in storage.
  "inspection.photo_removed": { exception: false, reasonRequired: false, subjects: ["inspection"] },

  // A room or a whole level taken off a draft inspection (UX review N3 follow-up).
  // Same subject and shape rule as a point: `before` holds the room's name and
  // level (or the level's name) and every point's text with its photo records
  // (id, blobName, fileName), because the delete cascades to all of them.
  "inspection.room_removed": { exception: false, reasonRequired: false, subjects: ["inspection"] },
  // The reason an inspection is being done (routine or after an event) corrected while it is still a draft.
  // `before` / `after` hold the reason, what happened and the linked event.
  "inspection.reason_changed": { exception: false, reasonRequired: false, subjects: ["inspection"] },
  "inspection.level_removed": { exception: false, reasonRequired: false, subjects: ["inspection"] },

  // B2 (review 2026-10-30): a completed inspection is reopened (exception: it unlocks a signed-off record),
  // then a delete either archives it (anything ever completed, with points or raised jobs) or hard-deletes
  // an untouched empty draft. `before` / `after` hold counts and the completion stamp, not content.
  "inspection.reopen": { exception: true, reasonRequired: false, subjects: ["inspection"] },
  "inspection.archive": { exception: true, reasonRequired: false, subjects: ["inspection"] },
  // An archived inspection brought back (DL-11). Same roles as archive; refused for one merged away.
  "inspection.restore": { exception: true, reasonRequired: false, subjects: ["inspection"] },
  "inspection.delete": { exception: true, reasonRequired: false, subjects: ["inspection"] },

  // Tenancy archive (D4): a tenancy or a lease document leaves the register
  // without being destroyed; only an empty draft is ever hard-deleted.
  "tenancy.archive": { exception: true, reasonRequired: true, subjects: ["tenancy"] },
  "tenancy.delete_draft": { exception: true, reasonRequired: false, subjects: ["tenancy"] },
  "tenancy.document_archive": { exception: true, reasonRequired: false, subjects: ["tenancy"] },
  "tenancy.document_restore": { exception: true, reasonRequired: false, subjects: ["tenancy"] },
  // An info sheet section or row taken off (D11). Before holds only the entry removed and its position;
  // one too big for a ledger row is split across several rows of the same correlation id (S3-6, infoSheetLedger.ts).
  "tenancy.info_sheet_row_delete": { exception: true, reasonRequired: false, subjects: ["tenancy"] },
  // Undo putting back what was just taken off (D11 re-check S3-2). After holds the entry and where it went. An
  // exception like the removal it answers, so the removal and its Undo show together in Decisions & exceptions.
  "tenancy.info_sheet_row_restore": { exception: true, reasonRequired: false, subjects: ["tenancy"] },
  // Rows added to an info sheet in one bulk add (D11 re-check S2-3). After holds only the rows added.
  "tenancy.info_sheet_rows_added": { exception: false, reasonRequired: false, subjects: ["tenancy"] },
  "tenancy.info_sheet_section_delete": { exception: true, reasonRequired: false, subjects: ["tenancy"] },
  "tenancy.info_sheet_section_restore": { exception: true, reasonRequired: false, subjects: ["tenancy"] },
  // Test data (D9): an admin marks a record as test data, or back. An
  // exception: it decides whether the record may leave Floorplan.
  "test_data.flag": { exception: true, reasonRequired: true, subjects: ["inspection", "job", "key", "tenancy", "vacancy"] },
  "tenancy.unarchive": { exception: true, reasonRequired: true, subjects: ["tenancy"] },

  // Stored-holdover reset, run once after deploy (WP23a)
  // A letter to a tenant printed or copied from Write a letter (LO-O3, L1): template name only, never the text.
  "tenancy.letter_copied": { exception: false, reasonRequired: false, subjects: ["tenancy"] },
  "tenancy.letter_printed": { exception: false, reasonRequired: false, subjects: ["tenancy"] },
  "tenancy.holdover_reset": { exception: false, reasonRequired: false, subjects: ["tenancy"] },

  // Pending schedule changes (WP26c, D24). The subject is the request
  // (schedule_change); the scope columns carry the tenancy and building. Staff ask
  // (change_requested, with why), a director ratifies or rejects it, the person
  // who asked may withdraw it; each needs its reason (a rejection its note). A
  // ratification is the exception: it writes the change onto the schedule, with
  // financialImpact the charge forgone over the relief's own days (positive =
  // money forgone) and how it was worked out in `computed`. Refused attempts are
  // `denied` rows on the request.
  "schedule.change_ratified": { exception: true, reasonRequired: true, subjects: ["schedule_change"] },
  "schedule.change_rejected": { exception: false, reasonRequired: true, subjects: ["schedule_change"] },
  "schedule.change_requested": { exception: false, reasonRequired: true, subjects: ["schedule_change"] },
  "schedule.change_withdrawn": { exception: false, reasonRequired: true, subjects: ["schedule_change"] },
  // A director taking a ratchet exemption off a review row, by editing or
  // deleting the row (WP26c review): the lease's ratchet holds that row and the
  // ones after it again, so the rent can go up. `before` holds the exemption as
  // it was. Anyone else's attempt is a `denied` row on the rate step.
  "schedule.ratchet_exemption_removed": { exception: true, reasonRequired: true, subjects: ["rate_step"] },

  // Schedule sign-off (WP24)
  "schedule.sign_off": { exception: false, reasonRequired: false, subjects: ["tenancy"] },
  "schedule.sign_off_cleared": { exception: true, reasonRequired: true, subjects: ["tenancy"] },
  "schedule.sign_off_revoke": { exception: true, reasonRequired: true, subjects: ["tenancy"] },

  // Rent reviews (WP25). The subject is the review; the row carries the tenancy
  // and building in its scope columns. The generator records schedule and
  // open_window as the system actor (tenancyReviewScheduleTimer). A basis update
  // is a person departing from the lease-derived snapshot, so it asks for a reason
  // and shows by default in Decisions & exceptions, as every reasoned code does.
  "rent_review.basis_update": { exception: true, reasonRequired: true, subjects: ["rent_review"] },
  "rent_review.commence": { exception: false, reasonRequired: false, subjects: ["rent_review"] },
  "rent_review.open_window": { exception: false, reasonRequired: false, subjects: ["rent_review"] },
  "rent_review.schedule": { exception: false, reasonRequired: false, subjects: ["rent_review"] },
  // Defects liability periods (sprint F1, LAUNCH-READINESS §5). Booking planned
  // maintenance inside a blocking period is an exception with a reason: RP may
  // be paying for work the builder owes.
  "defects_period.archive": { exception: true, reasonRequired: false, subjects: ["defects_period"] },
  "defects_period.create": { exception: false, reasonRequired: false, subjects: ["defects_period"] },
  "defects_period.restore": { exception: false, reasonRequired: false, subjects: ["defects_period"] },
  "defects_period.update": { exception: false, reasonRequired: false, subjects: ["defects_period"] },
  "job.defects_override": { exception: true, reasonRequired: true, subjects: ["job"] },

  // Service schedules (sprint F2, WP50). Job generation itself is not a
  // decision (the schedule was); the run rows record it.
  "service_schedule.archive": { exception: true, reasonRequired: false, subjects: ["service_schedule"] },
  "service_schedule.create": { exception: false, reasonRequired: false, subjects: ["service_schedule"] },
  // A manager closing out a due date without a Floorplan job (UX review E4).
  "service_schedule.mark_serviced": { exception: false, reasonRequired: false, subjects: ["service_schedule"] },
  "service_schedule.restore": { exception: false, reasonRequired: false, subjects: ["service_schedule"] },
  "service_schedule.skip_due": { exception: true, reasonRequired: true, subjects: ["service_schedule"] },
  "service_schedule.update": { exception: false, reasonRequired: false, subjects: ["service_schedule"] },

  // Rent reviews (WP26): calculate -> submit -> approve -> apply, and return,
  // waive, cancel, revert. The subject is the review; scope columns carry the
  // tenancy and building. index_pending is recorded with the person whose
  // calculation found the quarter unpublished; index_available by the CPI timer
  // (system). A submit that departs from the computed rent writes a second row,
  // rent_review.override, with computed vs chosen and the $ difference: that row
  // is the exception and carries the reason (PLAN §3.12 names the code). A submit
  // whose basis departs from the lease writes rent_review.basis_departure, the
  // lease's own result beside the rent submitted (the basis edits behind it
  // carried their reasons). A director overriding a check (C3 sign-off, C5 the
  // sanity band; Connor, 17 Oct) writes rent_review.director_override, an
  // exception with the reason, naming the check and its facts. rent_cache is the
  // generator (system) writing the RentPerAnnum cache of a review applied ahead
  // of its date, on the date. Waive, cancel and revert are exceptions with a
  // reason; return needs its note.
  "rent_review.apply": { exception: false, reasonRequired: false, subjects: ["rent_review"] },
  "rent_review.approve": { exception: false, reasonRequired: false, subjects: ["rent_review"] },
  "rent_review.basis_departure": { exception: true, reasonRequired: false, subjects: ["rent_review"] },
  "rent_review.calculate": { exception: false, reasonRequired: false, subjects: ["rent_review"] },
  "rent_review.cancel": { exception: true, reasonRequired: true, subjects: ["rent_review"] },
  "rent_review.director_override": { exception: true, reasonRequired: true, subjects: ["rent_review"] },
  "rent_review.index_available": { exception: false, reasonRequired: false, subjects: ["rent_review"] },
  "rent_review.index_pending": { exception: false, reasonRequired: false, subjects: ["rent_review"] },
  "rent_review.override": { exception: true, reasonRequired: true, subjects: ["rent_review"] },
  "rent_review.rent_cache": { exception: false, reasonRequired: false, subjects: ["rent_review"] },
  "rent_review.return": { exception: false, reasonRequired: true, subjects: ["rent_review"] },
  "rent_review.revert": { exception: true, reasonRequired: true, subjects: ["rent_review"] },
  "rent_review.submit": { exception: false, reasonRequired: false, subjects: ["rent_review"] },
  "rent_review.waive": { exception: true, reasonRequired: true, subjects: ["rent_review"] },

  // Lease events (WP32 option exercise, WP33 expiry and renewal). The subject is
  // the lease event; the scope columns carry the tenancy and building. The
  // generator records open, window_open, lapsed and renewal_referred as the
  // system actor (leaseEventsGeneratorTimer). A notice dated outside its window
  // is recorded as late_notice, an exception with the recorder's reason (PLAN
  // §3.12: late option notices need one); a director accepting it, or approving
  // with the schedule not signed off, writes director_override naming the check
  // (C10, C3; D23). option_exercised is the APPLY: expiry, options remaining,
  // the option-term rows and any market review, before and after. A rejection
  // and a cancellation are exceptions with their reason; each renewal outcome
  // carries what the directors decided.
  "lease_event.cancel": { exception: true, reasonRequired: true, subjects: ["lease_event"] },
  "lease_event.director_override": { exception: true, reasonRequired: true, subjects: ["lease_event"] },
  "lease_event.holdover": { exception: false, reasonRequired: false, subjects: ["lease_event"] },
  "lease_event.lapsed": { exception: false, reasonRequired: false, subjects: ["lease_event"] },
  "lease_event.late_notice": { exception: true, reasonRequired: true, subjects: ["lease_event"] },
  "lease_event.notice_recorded": { exception: false, reasonRequired: false, subjects: ["lease_event"] },
  "lease_event.open": { exception: false, reasonRequired: false, subjects: ["lease_event"] },
  "lease_event.option_exercised": { exception: false, reasonRequired: false, subjects: ["lease_event"] },
  "lease_event.option_rejected": { exception: true, reasonRequired: true, subjects: ["lease_event"] },
  "lease_event.renewal_referred": { exception: false, reasonRequired: false, subjects: ["lease_event"] },
  "lease_event.renewed": { exception: false, reasonRequired: false, subjects: ["lease_event"] },
  "lease_event.vacating": { exception: false, reasonRequired: false, subjects: ["lease_event"] },
  "lease_event.window_open": { exception: false, reasonRequired: false, subjects: ["lease_event"] },

  // Escalations (WP20). The subject is the escalation itself; the row carries
  // the job or tenant it is about in its scope columns. A withdrawal is the one
  // exception: a person decided the escalation was not needed.
  "escalation.acknowledge": { exception: false, reasonRequired: false, subjects: ["escalation"] },
  "escalation.auto_resolve": { exception: false, reasonRequired: false, subjects: ["escalation"] },
  // AF11: an admin switching an escalation policy on or off (Admin > System).
  "escalation.policy_switch": { exception: true, reasonRequired: false, subjects: ["escalation_policy"] },
  "escalation.raise": { exception: false, reasonRequired: false, subjects: ["escalation"] },
  "escalation.resolve": { exception: false, reasonRequired: false, subjects: ["escalation"] },
  "escalation.supersede": { exception: false, reasonRequired: false, subjects: ["escalation"] },
  "escalation.withdraw": { exception: true, reasonRequired: true, subjects: ["escalation"] },
  // JA: who a new job of each kind goes to when nobody is named (Admin > Job defaults).
  "job_defaults.set": { exception: false, reasonRequired: false, subjects: ["job_defaults"] },
  // DE-4: a procedure taken out of the library, and brought back. Its versions are never touched.
  "procedure.archive": { exception: false, reasonRequired: false, subjects: ["procedure"] },
  "procedure.restore": { exception: false, reasonRequired: false, subjects: ["procedure"] },
  // UX4: an admin setting a feature, or a section's features, on, off or preview for every role at once (Admin > Features).
  "feature_flag.set_all": { exception: false, reasonRequired: false, subjects: ["feature_flag"] },

  // Decision requests (jobs plan A1). The subject is the job the question is about
  // and `after` is the request itself; the escalation that chases it writes its own
  // rows beside, under the same correlation id. Taking a question back is the one
  // exception: a person decided it needed no answer, and says why.
  "decision.requested": { exception: false, reasonRequired: false, subjects: ["job"] },
  "decision.withdrawn": { exception: true, reasonRequired: true, subjects: ["job"] },

  // The answers (jobs plan A2). The subject is the job; `after` is the decision and
  // `reason` is its rationale, which every answer must give. Approve, deny, defer
  // and revise are what the platform is for, so none is an exception. A next step
  // ends two ways: the owner (or a manager) marks it done, with an optional note, or
  // a later decision on the job replaces it. The escalations they end write their
  // own rows beside, under the same correlation id.
  "decision.approve": { exception: false, reasonRequired: true, subjects: ["job"] },
  "decision.defer": { exception: false, reasonRequired: true, subjects: ["job"] },
  "decision.deny": { exception: false, reasonRequired: true, subjects: ["job"] },
  "decision.next_step_done": { exception: false, reasonRequired: false, subjects: ["job"] },
  "decision.next_step_replaced": { exception: false, reasonRequired: false, subjects: ["job"] },
  "decision.revise": { exception: false, reasonRequired: true, subjects: ["job"] },

  // Access-pattern monitoring (beta sprint S10, decision 15). The subject is the
  // person (UserID, or Entra oid when they have no AppUsers row); the actor of an
  // anomaly is the monitor. A profile change loosens or tightens what counts as
  // unusual, so it is an exception too.
  // Contractor details saved in Floorplan (updateContractorDetails): a changed
  // email redirects purchase orders, so the write is always an exception.
  // SECA-04: a second person confirming a changed contractor email or ABN (migration 196).
  "contractor.contact_confirm": { exception: true, reasonRequired: false, subjects: ["contractor"] },
  // Local overrides on a work request taken off (resetWorkRequestLocal): `before` holds the typed values, costs included.
  "work_request.reset_local": { exception: true, reasonRequired: false, subjects: ["work_request"] },
  // syncContractors copied a changed field from myBuildings (BL-8): `before` and `after` hold only the fields that differed.
  "contractor.sync": { exception: false, reasonRequired: false, subjects: ["contractor"] },
  "contractor.update": { exception: true, reasonRequired: false, subjects: ["contractor"] },
  "access.anomaly": { exception: true, reasonRequired: false, subjects: ["app_user"] },
  "access.profile_change": { exception: true, reasonRequired: false, subjects: ["app_user"] },
  // MYOB link (sprint M0). Link, re-link and unlink share one code; RuleApplied
  // says which. Always an exception: a change of who Floorplan acts as in MYOB
  // is the first thing the CFO audits.
  "myob.link": { exception: true, reasonRequired: false, subjects: ["myob_link"] },
  // The CFO's switches (sprint M1): set, pause, resume. Her note is the reason.
  "myob.control_change": { exception: true, reasonRequired: true, subjects: ["myob_control"] },
  // Incoming triage (S3, SEC-05): hiding an email from Incoming names who did it.
  "email.archive": { exception: false, reasonRequired: false, subjects: ["email"] },
  // Who owns an Incoming email (EB3). The inbound triage worker assigns a strong match itself
  // (system actor; RuleApplied says which rule), a manager assigns one from the Needs triage queue,
  // and a manager moving an assigned email to someone else is a reassignment, with an optional note.
  "email.assign": { exception: false, reasonRequired: false, subjects: ["email"] },
  "email.auto_assign": { exception: false, reasonRequired: false, subjects: ["email"] },
  "email.reassign": { exception: false, reasonRequired: false, subjects: ["email"] },
  // The proposal pipeline (sprint M3, decision 12): one row per step. An
  // exception (MYOB said no, the outcome is unknown, or the read-back differs)
  // and a withdrawal are exceptions; a withdrawal needs its reason.
  "myob.approve": { exception: false, reasonRequired: false, subjects: ["myob_proposal"] },
  "myob.exception": { exception: true, reasonRequired: false, subjects: ["myob_proposal"] },
  "myob.propose": { exception: false, reasonRequired: false, subjects: ["myob_proposal"] },
  "myob.push": { exception: false, reasonRequired: false, subjects: ["myob_proposal"] },
  "myob.withdraw": { exception: true, reasonRequired: true, subjects: ["myob_proposal"] },
  // The read-back sync (plan M10): MYOB now differs from what Floorplan sent,
  // the record is missing there, or the difference cleared. RuleApplied says which.
  "myob.discrepancy": { exception: true, reasonRequired: false, subjects: ["myob_proposal"] },
  // Johanne's lab (plan M5): her result for one scripted case on the
  // demonstration file, with her note. RuleApplied is the case id.
  "myob.lab_result": { exception: false, reasonRequired: true, subjects: ["myob_control"] },
  // Native email (EB1, PLAN §13): a send job queued (or put to a manager when it is large),
  // approved, cancelled, and its completion by the queue timer. The subject is the job.
  "correspondence.approve": { exception: false, reasonRequired: false, subjects: ["correspondence"] },
  "correspondence.cancel": { exception: false, reasonRequired: false, subjects: ["correspondence"] },
  "correspondence.queue": { exception: false, reasonRequired: false, subjects: ["correspondence"] },
  "correspondence.sent": { exception: false, reasonRequired: false, subjects: ["correspondence"] },
} as const satisfies Record<string, ActionDefinition>;

export type LedgerAction = keyof typeof LEDGER_ACTIONS;

export function ledgerActionDefinition(action: string): ActionDefinition | undefined {
  return (LEDGER_ACTIONS as Record<string, ActionDefinition>)[action];
}
