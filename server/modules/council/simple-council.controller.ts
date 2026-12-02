import { CouncilStreamService, streamCursor } from './council-stream.service';
import { HttpException, Inject } from '@nestjs/common';
import { DRIZZLE_DATABASE, type PostgresJsDatabase } from '../../common/platform';
import { Body, Controller, Get, Param, Patch, Post, Put, Query, Req, UseGuards, NotFoundException, Res, type CanActivate } from '@nestjs/common';
import type { Request, Response } from 'express';
import { NeedLogin } from '../../common/platform/need-login.decorator';
import { simpleExperienceEnvironmentEnabled } from '../../common/platform';
import { SimpleCouncilService } from './simple-council.service';
import { researchSkillCatalog } from '../research-skills/research-skills.catalog';
import type { CreateResearchConversationInput, ResearchConversationMessageInput, ResumeDailyReportInput } from '../../../shared/simple-conversation.interface';
import type { DeleteResearchConversationInput } from '../../../shared/research-deletion.interface';
import type { ResearchRecoveryInput } from '../../../shared/research-execution.interface';
import type { NativeAgentConfiguration } from '../../../shared/local-agents.interface';

/** A slow browser cannot turn a bounded replay batch into an unbounded response buffer. */
async function writeSse(response: Response, frame: string, signal: AbortSignal): Promise<void> {
  if (signal.aborted || response.destroyed) return;
  if (response.write(frame)) return;
  await new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer); response.off('drain', done); response.off('close', done);
      signal.removeEventListener('abort', done); resolve();
    };
    const timer = setTimeout(() => { response.destroy(); done(); }, 10_000);
    response.once('drain', done); response.once('close', done);
    signal.addEventListener('abort', done, { once: true });
  });
}

export class ResearchConversationEnabledGuard implements CanActivate {
  canActivate(): boolean {
    if (!simpleExperienceEnvironmentEnabled()) throw new NotFoundException('Research conversations unavailable');
    return true;
  }
}
@UseGuards(ResearchConversationEnabledGuard)
@Controller('api/research-conversations')
export class ResearchConversationsController {
  constructor(private readonly conversations: SimpleCouncilService, @Inject(DRIZZLE_DATABASE) private readonly db: PostgresJsDatabase) {}
  @NeedLogin() @Get('skills') skills() { return { items: researchSkillCatalog() }; }
  @NeedLogin() @Get() async list(@Req() request: Request, @Query('search') search?: string) { return { items: await this.conversations.list(request.userContext.userId, search) }; }
  @NeedLogin() @Post() create(@Req() request: Request, @Body() input: CreateResearchConversationInput) { return this.conversations.create(request.userContext.userId, input); }
  @NeedLogin() @Get(':id/events')
  async events(@Req() request: Request, @Res() response: Response, @Param('id') id: string) {
    let cursor = streamCursor(request.headers['last-event-id']);
    const owner = request.userContext.userId;
    await this.conversations.assertStreamVisible(owner, id);
    const journal = new CouncilStreamService(this.db);
    response.setHeader('Content-Type', 'text/event-stream');
    response.setHeader('Cache-Control', 'no-cache, no-transform');
    response.setHeader('X-Accel-Buffering', 'no');
    response.flushHeaders();
    let closed = false, prior = '';
    const openedAt = Date.now();
    const subscription = new AbortController();
    const close = () => { closed = true; subscription.abort(); };
    response.on('close', close);
    try {
      while (!closed && Date.now() - openedAt < 25_000) {
        // Revalidate full owner/team/source visibility, not just the opening request.
        await this.conversations.assertStreamVisible(owner, id);
        const view = await this.conversations.get(owner, id);
        const events = await journal.read(owner, id, cursor);
        for (const event of events) {
          if (closed) break;
          await writeSse(response, `id: ${event.seq}\nevent: ${event.event_type}\ndata: ${JSON.stringify({ ...event.payload as object, revision: event.revision })}\n\n`, subscription.signal);
          cursor = String(event.seq);
        }
        const state = JSON.stringify(view);
        if (state !== prior) {
          await writeSse(response, `event: snapshot\ndata: ${state}\n\n`, subscription.signal);
          prior = state;
        } else await writeSse(response, ': heartbeat\n\n', subscription.signal);
        if (view.status !== 'running' && !view.initializing && events.length < 200) break;
        await journal.wait(id, subscription.signal);
      }
    } catch (error) {
      if (!closed && error instanceof HttpException && [400, 403, 404, 409].includes(error.getStatus())) {
        await writeSse(response, 'event: unavailable\ndata: {}\n\n', subscription.signal);
      }
    }
    finally { response.off('close', close); response.end(); }
  }
  @NeedLogin() @Get(':id') get(@Req() request: Request, @Param('id') id: string) { return this.conversations.get(request.userContext.userId, id); }
  @NeedLogin() @Post(':id/messages') message(@Req() request: Request, @Param('id') id: string, @Body() input: ResearchConversationMessageInput) { return this.conversations.addMessage(request.userContext.userId, id, input); }
  @NeedLogin() @Post(':id/recovery') recovery(@Req() request:Request,@Param('id') id:string,@Body() input:ResearchRecoveryInput){return this.conversations.recover(request.userContext.userId,id,input);}
  @NeedLogin() @Post(':id/runtime-recovery') runtimeRecovery(@Req() request: Request, @Param('id') id: string,
    @Body() input: import('../../../shared/research-runtime.interface').CouncilRuntimeRecoveryInput) {
    return this.conversations.recoverRuntime(request.userContext.userId, id, input);
  }
  @NeedLogin() @Post(':id/resume-report') resumeReport(@Req() request: Request, @Param('id') id: string, @Body() input: ResumeDailyReportInput) {
    return this.conversations.resumeReport(request.userContext.userId, id, input);
  }
  @NeedLogin() @Post(':id/delete') delete(@Req() request: Request, @Param('id') id: string, @Body() input: DeleteResearchConversationInput) {
    return this.conversations.delete(request.userContext.userId, id, input);
  }
  @NeedLogin() @Post(':id/stop') stop(@Req() request:Request,@Param('id') id:string){return this.conversations.stop(request.userContext.userId,id);}
  @NeedLogin() @Get(':id/members/:memberId/result') result(@Req() request:Request,@Param('id') id:string,@Param('memberId') memberId:string){return this.conversations.memberResult(request.userContext.userId,id,memberId);}
  @NeedLogin() @Patch(':id') rename(@Req() request: Request, @Param('id') id: string, @Body() input: { title: string; requestKey: string }) { return this.conversations.rename(request.userContext.userId, id, input); }
}

@NeedLogin()
@Controller('api/research-execution')
export class ResearchExecutionController {
  constructor(private readonly conversations:SimpleCouncilService){}
  @Get('readiness') readiness(@Req() request:Request){return this.conversations.executionReadiness(request.userContext.userId);}
  @Put(':id/configuration') configure(@Req() request:Request,@Param('id') id:string,@Body() input:NativeAgentConfiguration){return this.conversations.configureMember(request.userContext.userId,id,input);}
}
