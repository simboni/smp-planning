import { Module } from "@nestjs/common";
import { AccessModule } from "../access/access.module";
import { AuditModule } from "../audit/audit.module";
import { JournalController } from "./journal.controller";
import { JournalService } from "./journal.service";

/**
 * Daily Journal (docs/journal.md): an end-of-day check-in per member — done,
 * tomorrow's focus, blockers (linked to tasks) plus a private mood and note.
 * Reads the tasks, time tracking, leave and departments modules' tables;
 * writes inbox notifications for blockers and comments, and the inbox
 * surfaces the daily reminder (journal.support.ts).
 */
@Module({
  imports: [AccessModule, AuditModule],
  controllers: [JournalController],
  providers: [JournalService],
})
export class JournalModule {}
