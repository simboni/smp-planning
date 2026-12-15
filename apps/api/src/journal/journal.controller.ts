import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
import { AuthedRequest, JwtAuthGuard, WorkspaceGuard } from "../auth/guards";
import { JournalService } from "./journal.service";

/**
 * Daily Journal routes. All workspace-scoped; who may read whose entries is
 * decided in the service (author, admins, department heads, or the whole
 * workspace depending on the setting).
 */
@Controller("journal")
@UseGuards(JwtAuthGuard, WorkspaceGuard)
export class JournalController {
  constructor(private readonly journal: JournalService) {}

  private ctx(req: AuthedRequest) {
    return { workspaceId: req.workspaceId!, userId: req.userId!, role: req.role! };
  }

  @Get("today")
  today(@Req() req: AuthedRequest, @Query("date") date?: string) {
    return this.journal.today(this.ctx(req), date);
  }

  @Get("me")
  mine(@Req() req: AuthedRequest, @Query("from") from?: string, @Query("to") to?: string) {
    return this.journal.mine(this.ctx(req), from, to);
  }

  @Get("team")
  team(@Req() req: AuthedRequest, @Query("date") date?: string) {
    return this.journal.team(this.ctx(req), date);
  }

  @Get("blockers")
  blockers(@Req() req: AuthedRequest) {
    return this.journal.openBlockers(this.ctx(req));
  }

  @Get("week")
  week(@Req() req: AuthedRequest, @Query("weekStart") weekStart?: string) {
    return this.journal.week(this.ctx(req), weekStart);
  }

  @Get("people/:userId")
  person(
    @Req() req: AuthedRequest,
    @Param("userId", ParseUUIDPipe) userId: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    return this.journal.person(this.ctx(req), userId, from, to);
  }

  @Put("entries/:date")
  save(@Req() req: AuthedRequest, @Param("date") date: string, @Body() body: Record<string, unknown>) {
    return this.journal.save(this.ctx(req), date, body ?? {});
  }

  @Delete("entries/:date")
  @HttpCode(204)
  async remove(@Req() req: AuthedRequest, @Param("date") date: string) {
    await this.journal.remove(this.ctx(req), date);
  }

  @Post("entries/:id/resolve-blocker")
  @HttpCode(200)
  async resolve(@Req() req: AuthedRequest, @Param("id", ParseUUIDPipe) id: string) {
    await this.journal.resolveBlocker(this.ctx(req), id);
    return { ok: true };
  }

  @Post("entries/:id/comments")
  comment(@Req() req: AuthedRequest, @Param("id", ParseUUIDPipe) id: string, @Body() body: { body?: unknown }) {
    return this.journal.comment(this.ctx(req), id, body?.body);
  }

  @Delete("comments/:id")
  @HttpCode(204)
  async deleteComment(@Req() req: AuthedRequest, @Param("id", ParseUUIDPipe) id: string) {
    await this.journal.deleteComment(this.ctx(req), id);
  }

  @Post("entries/:id/reactions")
  @HttpCode(200)
  async react(@Req() req: AuthedRequest, @Param("id", ParseUUIDPipe) id: string, @Body() body: { emoji?: unknown }) {
    await this.journal.react(this.ctx(req), id, body?.emoji);
    return { ok: true };
  }

  @Get("settings")
  settings(@Req() req: AuthedRequest) {
    return this.journal.getSettings(this.ctx(req));
  }

  @Patch("settings")
  updateSettings(@Req() req: AuthedRequest, @Body() body: Record<string, unknown>) {
    return this.journal.updateSettings(this.ctx(req), body ?? {});
  }
}
