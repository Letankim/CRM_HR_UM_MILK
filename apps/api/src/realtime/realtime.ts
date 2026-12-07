import type { FastifyInstance } from 'fastify';
import { Server, type Socket } from 'socket.io';
import type { AuthService } from '../auth/auth.service.js';
import { ACCESS_COOKIE, type TokenService } from '../auth/tokens.js';

export const SocketEvents = {
  FORCE_LOGOUT: 'auth:forceLogout',
  NOTIFICATION: 'notification:new',
  ATTENDANCE: 'attendance:event',
  SCHEDULE_PUBLISHED: 'schedule:published',
  SWAP_UPDATED: 'swap:updated',
  EMERGENCY: 'emergency:new',
  ACCOUNT_PENDING: 'account:pending',
  MAINTENANCE_UPDATED: 'system:maintenance',
  DATA_PARTITION_CHANGED: 'system:partitionChanged',
  PAYROLL_UPDATED: 'payroll:updated',
  TICKET_UPDATED: 'ticket:updated',
} as const;

const rooms = {
  user: (id: string) => `user:${id}`,
  role: (role: string) => `role:${role}`,
  branch: (id: string) => `branch:${id}`,
  allBranches: 'branch:ALL',
};

/**
 * Socket.IO dùng chung process với API để phát sự kiện ngay sau khi ghi
 * Google Sheets thành công. Xác thực bằng cùng cookie access token.
 */
export class Realtime {
  readonly io: Server;

  constructor(
    app: FastifyInstance,
    tokens: TokenService,
    private readonly auth: AuthService,
    corsOrigin: string,
    extraOrigins: readonly string[] = [],
    allowLocalhost = process.env.NODE_ENV !== 'production',
  ) {
    const allowed = new Set([corsOrigin, ...extraOrigins].map((x) => x.trim().replace(/\/+$/, '')).filter(Boolean));
    this.io = new Server(app.server, {
      path: '/socket.io',
      cors: {
        origin: (origin, callback) => {
          const clean = origin?.trim().replace(/\/+$/, '');
          if (!clean || allowed.has(clean) || (allowLocalhost && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(clean))) {
            callback(null, true);
          } else {
            callback(new Error('CORS_ORIGIN_DENIED'), false);
          }
        },
        credentials: true,
      },
      serveClient: false,
    });

    this.io.use(async (socket, next) => {
      try {
        const cookies = app.parseCookie(socket.handshake.headers.cookie ?? '');
        const authToken =
          typeof socket.handshake.auth?.token === 'string' ? socket.handshake.auth.token : undefined;
        const cookieToken = cookies[ACCESS_COOKIE];
        if (!authToken && !cookieToken) return next(new Error('UNAUTHORIZED'));
        let claims;
        if (authToken) {
          try { claims = await tokens.verifyAccess(authToken); } catch {
            if (!cookieToken || cookieToken === authToken) throw new Error('UNAUTHORIZED');
          }
        }
        if (!claims && cookieToken) claims = await tokens.verifyAccess(cookieToken);
        if (!claims) return next(new Error('UNAUTHORIZED'));
        const user = auth.resolveSession(claims);
        if (auth.resolvePinState(user).required) return next(new Error('PIN_CHANGE_REQUIRED'));
        socket.data.userId = user.id;
        socket.data.sv = user.session_version;
        socket.data.role = user.role;
        socket.data.branchScope = auth.resolveEffectiveBranchScope(user);
        next();
      } catch {
        next(new Error('UNAUTHORIZED'));
      }
    });

    this.io.on('connection', (socket: Socket) => {
      socket.join(rooms.user(socket.data.userId));
      socket.join(rooms.role(socket.data.role));
      if (socket.data.role !== 'THU_VIEC' && socket.data.role !== 'CHINH_THUC') {
        const scope = socket.data.branchScope as 'ALL' | string[];
        if (scope === 'ALL') socket.join(rooms.allBranches);
        else for (const b of scope) socket.join(rooms.branch(b));
      }
    });
  }

  /** Thu hồi phiên: đẩy sự kiện rồi ngắt mọi kết nối của user (FLOW-01). */
  forceLogout(userId: string, reason: string): void {
    const room = rooms.user(userId);
    this.io.to(room).emit(SocketEvents.FORCE_LOGOUT, { reason });
    this.io.in(room).disconnectSockets(true);
  }

  private isActiveSocket(s: Socket): ReturnType<AuthService['getUserById']> | null {
    const uid = String(s.data.userId || '');
    const live = uid ? this.auth.getUserById(uid) : undefined;
    if (!live || live.status !== 'ACTIVE' || live.session_version !== s.data.sv) { s.disconnect(true); return null; }
    return live;
  }

  toUser(userId: string, event: string, payload: unknown): void {
    for (const s of this.io.sockets.sockets.values()) if (s.data.userId === userId && this.isActiveSocket(s)) s.emit(event, payload);
  }

  toRole(role: string, event: string, payload: unknown): void {
    for (const s of this.io.sockets.sockets.values()) {
      const live = this.isActiveSocket(s);
      if (live && live.role === role) s.emit(event, payload);
    }
  }

  /** Gửi tới người phụ trách chi nhánh và người có phạm vi ALL. */
  toBranch(branchId: string, event: string, payload: unknown): void {
    this.toTargets({ branchId, roles: ['ADMIN', 'HR', 'STORE'] }, event, payload);
  }

  /** Gửi chính xác tới các kết nối khớp (Chi nhánh + Vai trò + Cá nhân), khóa chặt STORE theo đúng chi nhánh phụ trách và loại trừ người tạo. */
  toTargets(opts: { branchId?: string; roles?: string[]; userIds?: string[]; excludeUserId?: string }, event: string, payload: unknown): void {
    const targetBranch = opts.branchId && opts.branchId !== 'ALL' ? opts.branchId : '';
    const roleSet = new Set(opts.roles ?? []);
    const userSet = new Set((opts.userIds ?? []).filter((u) => u && u !== opts.excludeUserId));
    for (const s of this.io.sockets.sockets.values()) {
      const uid = String(s.data.userId || '');
      if (opts.excludeUserId && uid === opts.excludeUserId) continue;
      const liveUser = this.isActiveSocket(s);
      if (!liveUser) continue;
      if (userSet.has(uid)) { s.emit(event, payload); continue; }
      const role = String(liveUser.role);
      if (!roleSet.has(role)) continue;
      const scope = this.auth.resolveEffectiveBranchScope(liveUser);
      if (role === 'STORE' || role === 'THU_VIEC' || role === 'CHINH_THUC') {
        if (!targetBranch || (Array.isArray(scope) && scope.includes(targetBranch))) s.emit(event, payload);
        continue;
      }
      if (!targetBranch || scope === 'ALL' || (Array.isArray(scope) && scope.includes(targetBranch))) {
        s.emit(event, payload);
      }
    }
  }

  /** Phát sự kiện toàn hệ thống tới mọi kết nối hợp lệ đang mở (Backoffice & Cổng NV). */
  broadcast(event: string, payload: unknown): void {
    for (const [, s] of this.io.sockets.sockets) {
      if (this.isActiveSocket(s)) s.emit(event, payload);
    }
  }

  connectionCount(): number {
    return this.io.engine.clientsCount;
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.io.close(() => resolve()));
  }
}
