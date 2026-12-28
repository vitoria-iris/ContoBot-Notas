import { createHash, timingSafeEqual } from 'node:crypto';
import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const digest = (value: string) => createHash('sha256').update(value).digest();

/** The panel's own key. Without PANEL_TOKEN these routes do not exist. */
@Injectable()
export class PanelTokenGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const token = this.config.get<string>('PANEL_TOKEN');
    if (!token) throw new NotFoundException();
    const header = context
      .switchToHttp()
      .getRequest<{ headers: Record<string, string | undefined> }>()
      .headers.authorization;
    if (!timingSafeEqual(digest(header ?? ''), digest(`Bearer ${token}`)))
      throw new UnauthorizedException();
    return true;
  }
}
