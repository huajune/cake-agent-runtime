import { Injectable } from '@nestjs/common';
import { Subject } from 'rxjs';

/** 事务成功后立即断开本机实例。跨进程仍以库内版本和每次授权复查为准。 */
@Injectable()
export class HostingRevocations extends Subject<string> {}
