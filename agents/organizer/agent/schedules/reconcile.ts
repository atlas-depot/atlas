import { defineSchedule } from "eve/schedules";
import { repairMissedWork } from "../../recovery-runtime.ts";

export default defineSchedule({
  cron: "0 * * * *",
  run: repairMissedWork,
});
