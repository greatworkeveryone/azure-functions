// Registers the adapters this package ships. Importing this module is what makes
// jobs, tenancies, rent reviews (WP26), lease events (WP32, WP33), pending schedule changes (WP26c),
// attributed approvals and variances (WP43a-2), cover while away (AW1), system health, and the AF5 approvals (leave, broadcast, procedure) escalatable; other packages register their own from their own
// modules with registerAdapter.

import { absenceCoverAdapter } from "./absenceCover";
import { absenceSenderToldAdapter } from "./absenceSenderTold";
import { absenceStillOutAdapter } from "./absenceStillOut";
import { absenceTakenBackAdapter } from "./absenceTakenBack";
import { approvalAttributionAdapter } from "./approvalAttribution";
import { broadcastAdapter } from "./broadcast";
import { contractorContactAdapter } from "./contractorContact";
import { defectsPeriodAdapter } from "./defectsPeriod";
import { reviewNoticeAdapter } from "./reviewNotice";
import { jobAdapter } from "./job";
import { jobPartDoneAdapter } from "./jobPartDone";
import { leaseEventAdapter } from "./leaseEvent";
import { leaveRequestAdapter } from "./leaveRequest";
import { procedureAdapter } from "./procedure";
import { registerAdapter } from "./registry";
import { rentReviewAdapter } from "./rentReview";
import { scheduleChangeAdapter } from "./scheduleChange";
import { serviceScheduleAdapter } from "./serviceSchedule";
import { systemAdapter } from "./system";
import { tenancyAdapter } from "./tenancy";

registerAdapter(absenceCoverAdapter);
registerAdapter(absenceSenderToldAdapter);
registerAdapter(absenceStillOutAdapter);
registerAdapter(absenceTakenBackAdapter);
registerAdapter(approvalAttributionAdapter);
registerAdapter(broadcastAdapter);
registerAdapter(contractorContactAdapter);
registerAdapter(defectsPeriodAdapter);
registerAdapter(jobAdapter);
registerAdapter(jobPartDoneAdapter);
registerAdapter(leaseEventAdapter);
registerAdapter(leaveRequestAdapter);
registerAdapter(procedureAdapter);
registerAdapter(reviewNoticeAdapter);
registerAdapter(rentReviewAdapter);
registerAdapter(scheduleChangeAdapter);
registerAdapter(serviceScheduleAdapter);
registerAdapter(systemAdapter);
registerAdapter(tenancyAdapter);

export { getAdapter, registerAdapter, registeredSubjectTypes, requireAdapter, unregisterAdapter } from "./registry";
export type { ConditionRef, EscalationAdapter, SubjectSummary } from "./registry";
