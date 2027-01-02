import {registerMaintenance} from './maintenance-routes.js';
import {registerB07Realtime} from './b07-realtime-routes.js';
import {invoiceAuthorization} from '../../../packages/storage/src/order-invoice.js';
import {registerRecoveryRoutes} from './recovery-routes.js';
import {registerAIRoutes} from './ai-routes.js';
import {registerIntegrationRoutes} from './integration-routes.js';
import {registerSupportRoutes} from './support-routes.js';
import {registerServiceRoutes} from './service-routes.js';
import {registerInvoiceRoutes} from './invoice-routes.js';
import {registerB08} from './b08-routes.js';
import {b08Roles} from '../../../packages/storage/src/b08-feedback.js';
import {findApprovalReceipt} from '../../../packages/storage/src/b07-approvals.js';
import {registerApprovalRoutes,approvalRoles} from './b07-approval-routes.js';
import {reportAccess} from '../../../packages/storage/src/b06-reports.js';
import {registerB06} from './b06-routes.js';
import {channelCommands} from '../../../packages/storage/src/b06-channel.js';
import {registerShiftRoutes} from './b05-routes.js';
import {listMisc,writeMisc,miscRoles} from '../../../packages/storage/src/b04-misc.js';
import {registerRoomCare} from './b03-routes.js';
import type {PoolClient} from 'pg';
import {roomCareRoles,directors} from '../../../packages/storage/src/b03-room-care.js';
import {changePreview,changeStay,cancelStay} from '../../../packages/storage/src/b02-stay-changes.js';
import {B01Error,listHourlyRules,setHourlyRule,listPriceLimits,setPriceLimit,setDailyRange,previewB01,listPriceAdjustments,adjustPrice} from '../../../packages/storage/src/b01-pricing.js';
import {workbench,history,storeSummary} from '../../../packages/storage/src/workbench.js';
import {quoteStoredRates} from '../../../packages/pricing/src/persistence.js';
import {withEmployeeScope} from '../../../packages/storage/src/scope.js';
import {createLinkedGroup,linkedGroup,postLinkedFolio,linkedCheckoutPreview,linkedCheckout} from '../../../packages/storage/src/linked-folio.js';
import {b03CleaningRoles, cleaningRoles, cleaningAuthorization, confirmClean, setCleaningGrant} from '../../../packages/storage/src/cleaning-confirm.js';
import { convertHourly, initializeDay,auditPreview,auditRun,reconciliation,stayAccount,checkoutPreview,checkout,lockNightPrice } from '../../../packages/storage/src/settlement.js';
import { checkIn, postFolio, folio } from '../../../packages/storage/src/folio.js';
import { setDailyRate, nightlyPrices } from '../../../packages/storage/src/calendar-pricing.js';
import { PricingError,validatedBusinessDate } from '../../../packages/pricing/src/calendar.js';
import { randomUUID } from 'node:crypto';
import express, { type Request, type Response, type NextFunction } from 'express';
import type { Database } from '../../../packages/storage/src/postgres.js';
import { addMaintenance,assign,availability,book,bookingRoles,InventoryError,reservations } from '../../../packages/storage/src/inventory.js';
import { CatalogError, catalogCommand, listCatalog } from '../../../packages/storage/src/catalog.js';
import { CommandError, findPropertyCommandResult } from '../../../packages/storage/src/command.js';
import { PropertyScopeError } from '../../../packages/storage/src/scope.js';
import { identityTransaction } from '../../../packages/identity/src/transaction.js';
import { requireStoreRoles, properties, authenticate, logout, selectProperty, sessionView, type SessionLockMode } from '../../../packages/identity/src/sessions.js';
import { changeAccess, claimInvite, invite, staff } from '../../../packages/identity/src/staff.js';
import { recover } from '../../../packages/identity/src/recovery.js';
import { choiceVersion, IdentityError, uid, type Role } from '../../../packages/identity/src/types.js';

type Endpoint = (req: Request, res: Response) => Promise<void>;

export function identityRoutes(db: Database, origin: string, catalogDb?: Database, inventoryReady=false, inventoryWriteFence=false, stateReady=false, pricingReady=false,folioReady=false,settlementReady=false,linkedReady=false,businessReady=false,workbenchReady=false,b01Ready=false,b02Ready=false,b03Ready=false,b04Ready=false,b05Ready=false,b06Ready=false,b07Ready=false,b05ShiftReadReady=false,b08Ready=false,paymentChannelsReady=false,invoiceReady=false,subscriptionReady=false,supportReady=false,integrationReady=false,aiReady=false,recoveryReady=false,maintenanceReady=false) {
  const router = express.Router();
  const local = new URL(origin).protocol === 'http:';
  const cookieName = local ? 'pms_c03_local_session_' + (new URL(origin).port || '80') : '__Host-pms_session';
  const options = { httpOnly: true, secure: !local, sameSite: 'strict' as const, path: '/' };
  const cookie = (req: Request) => req.headers.cookie?.split(';')
    .map(item => item.trim()).find(item => item.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  const hits = new Map<string, { until: number; count: number }>();
  function throttle(req: Request) {
    const now = Date.now();
    for (const [key, v] of hits) if (v.until <= now) hits.delete(key);
    const key = req.ip ?? 'local';
    const current = hits.get(key);
    if (current ? current.count >= 24 : hits.size >= 1024) throw new IdentityError(429, 'IDENTITY_RETRY_LATER');
    hits.set(key, current ? { ...current, count: current.count + 1 } : { until: now + 60_000, count: 1 });
  }

  router.use((req, res, next) => {
    res.locals.requestId = randomUUID();
    res.set({ 'Cache-Control': 'no-store', 'X-Request-Id': res.locals.requestId as string });
    if (req.method === 'POST' && ((req.get('Origin') !== origin && !(integrationReady && !req.get('Origin') && /^\/open\/properties\//.test(req.path))) || !req.is('application/json'))) {
      res.status(403).json({ code: 'ORIGIN_NOT_ALLOWED', request_id: res.locals.requestId }); return;
    }
    next();
  });
  const ordinaryJson=express.json({limit:'8kb'});
  const rateRangeJson=express.json({limit:'16kb'});
  const attachmentJson=express.json({limit:'8mb'});
  router.use((req,res,next)=>{
    if(b01Ready && req.method==='POST' && /^\/properties\/[0-9a-f-]+\/daily-rates\/range\/?$/i.test(req.path)) return rateRangeJson(req,res,next);
    if(b08Ready && req.method==='POST' && /^\/properties\/[0-9a-f-]+\/attachments\/?$/i.test(req.path)) return attachmentJson(req,res,next);
    return ordinaryJson(req,res,next);
  });

  const wrap = (fn: Endpoint) => (req: Request, res: Response, next: NextFunction) => {
    void fn(req, res).catch(next);
  };
  const body = (req: Request): Record<string, unknown> => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw new IdentityError(422, 'INVALID_BODY');
    return req.body as Record<string, unknown>;
  };

  router.post('/auth/login', wrap(async (req, res) => {
    throttle(req);
    const input = body(req);
    const token = await authenticate(db, input.account, input.password, cookie(req));
    res.cookie(cookieName, token, { ...options, maxAge: 12 * 60 * 60 * 1000 }).status(204).end();
  }));
  router.post('/auth/logout', wrap(async (req, res) => {
    await logout(db, cookie(req));
    res.clearCookie(cookieName, options).status(204).end();
  }));
  router.get('/me/properties', wrap(async (req, res) => {
    res.json(await sessionView(db, cookie(req),supportReady));
  }));
  router.post('/me/properties/select', wrap(async (req, res) => {
    const input = body(req);
    res.json(await selectProperty(db, cookie(req), uid(input.tenantId), uid(input.propertyId)));
  }));
  router.get('/me/staff', wrap(async (req, res) => {
    const value = req.query.selectionVersion;
    const version = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
    const rows=await staff(db, cookie(req), choiceVersion(version),b07Ready?'share':'update');
    res.json(b03Ready?rows.map(row=>row.roles.includes('manager')?{...row,canGrantClean:true}:row):rows);
  }));
  router.post('/me/staff/invite', wrap(async (req, res) => {
    const input = body(req);
    const code = await invite(db, cookie(req), choiceVersion(input.selectionVersion), input.account, input.role);
    res.status(201).json({ code });
  }));
  router.post('/me/staff/access', wrap(async (req, res) => {
    const input = body(req);
    await changeAccess(db, cookie(req), choiceVersion(input.selectionVersion), uid(input.user), input.enabled);
    res.status(204).end();
  }));
  router.post('/auth/invitations/claim', wrap(async (req, res) => {
    throttle(req);
    const input = body(req);
    await claimInvite(db, input.code, input.password, cookie(req));
    res.status(204).end();
  }));
  router.post('/auth/recovery/claim', wrap(async (req, res) => {
    throttle(req);
    const input = body(req);
    await recover(db, input.code, input.password);
    res.clearCookie(cookieName, options).status(204).end();
  }));

  if (catalogDb) {
    // One startup snapshot for every scoped command, including the separately authorized cleaning grant.
    const readyScope={b01Ready,b02Ready,b03Ready,b04Ready,b05Ready,b06Ready,b07Ready,b05ShiftReadReady,b08Ready,paymentChannelsReady,invoiceReady,subscriptionReady,supportReady,integrationReady,aiReady,recoveryReady};
    // Hold the identity selection/access row through the scoped catalog
    // transaction, so switch/logout cannot race the authorized command.
    const catalogAccess = (workingRole: (req: Request) => unknown, sessionMode:(req:Request)=>SessionLockMode=()=>'update') => <T>(req: Request, version: number, run: (s: {
      tenantId: string; propertyId: string; actorId: string; authorizationVersion: number; propertyVersion: number; b01Ready?: boolean; b02Ready?: boolean; b03Ready?: boolean; b04Ready?: boolean; b05Ready?: boolean; b06Ready?: boolean; b07Ready?: boolean; b05ShiftReadReady?: boolean; b08Ready?: boolean; paymentChannelsReady?: boolean; invoiceReady?:boolean; subscriptionReady?:boolean; activeRole?: Role;
    }, identity:PoolClient) => Promise<T>, roles:readonly Role[]=['admin'], expectedProperty?:string,wrongPropertyStatus:403|409=409) => identityTransaction(db, async tx => {
      const { s, scope } = await requireStoreRoles(tx, cookie(req), version,roles,sessionMode(req));
      if (expectedProperty && expectedProperty!==scope.property_id) throw new InventoryError(wrongPropertyStatus,wrongPropertyStatus===403?'SCOPE_DENIED':'STORE_SELECTION_CHANGED');
      const requested=b03Ready?workingRole(req):undefined;
      if(requested!==undefined && (!roles.includes(requested as Role)||!scope.roles.includes(requested as Role)))throw new InventoryError(403,'STORE_ROLE_REQUIRED');
      return run({tenantId: scope.tenant_id, propertyId: scope.property_id, actorId:s.user_id,
        authorizationVersion:scope.membership_version, propertyVersion:scope.property_version,...readyScope,activeRole:requested as Role|undefined},tx);
    });
    // Bind role semantics at route registration. Never infer a working role from a
    // business field inside the shared store-authorization transaction.
    // Explicitly reviewed, read-only route registrations. Unknown/new paths
    // and all business commands retain the original exclusive session lock.
    // A shared lock still blocks selection/logout mutation through the read.
    const pureScopedReads=new Set([
      '/me/catalog','/properties/:p/reservations/:r/misc-charges',
      '/properties/:p/hourly-rules','/properties/:p/price-limits','/properties/:p/price-preview','/properties/:p/reservations/:r/price-adjustments',
      '/properties/:p/workbench','/properties/:p/workbench/changes','/properties/:p/history','/properties/:p/reservation-price-preview',
      '/properties/:p/reservations','/properties/:p/reservations/:r','/properties/:p/availability','/properties/:p/reservations/:r/nightly-prices',
      '/properties/:p/linked-groups/:g','/properties/:p/linked-groups/:g/checkout-preview',
      '/properties/:p/reservations/:r/account','/properties/:p/day-reconciliation','/properties/:p/night-audit/preview','/properties/:p/reservations/:r/checkout-preview','/properties/:p/operations/:op','/properties/:p/reservations/:r/folio',
      '/properties/:p/approvals','/properties/:p/approvals/preview',
      // These specific employee-facing list/status implementations are read-only; platform support reads
      // that create an audit record, model use and application executions are separate routes.
      '/properties/:p/subscription',
      '/properties/:p/support/operators/:o','/properties/:p/support/grants','/properties/:p/support/audit',
      '/properties/:p/integrations/grants','/properties/:p/integrations/approvals',
      '/properties/:p/ai/status','/properties/:p/ai/config','/properties/:p/ai/usage',
      // S05 metadata/grant poll SQL reads only. Commands and authorization changes remain exclusive.
      '/properties/:p/recovery/status','/properties/:p/recovery/grants','/properties/:p/store-maintenance',
      '/properties/:p/housekeeping/staff','/properties/:p/rooms/:id/maintenance',
      '/properties/:p/shifts/orders','/properties/:p/shifts/unsettled',
      '/properties/:p/shifts/preview','/properties/:p/shifts/history','/properties/:p/shifts/overview','/properties/:p/shifts/:id','/properties/:p/shifts/:id/export',
      '/properties/:p/reports/operating','/me/reports/operating','/properties/:p/reports/channel',
      '/properties/:p/attachments','/properties/:p/attachments/:id/deletion-requests','/properties/:p/feedback','/properties/:p/feedback/screenshots/archive','/properties/:p/exports'
    ]);
    const workingRole=(req:Request)=>req.method==='POST'?req.body?.role:req.query.role;
    const withWorkingRole=catalogAccess(workingRole,req=>b07Ready&&req.method==='GET'&&pureScopedReads.has(req.route?.path)?'share':'update');
    // Ticket creation/consumption only changes independent ticket rows; stream
    // polling reads. All use the same full property/session grant revalidation.
    const withLiveRead=catalogAccess(workingRole,()=>b07Ready?'share':'update');
    const withStoreGrant=catalogAccess(()=>undefined);
    router.get('/me/catalog', wrap(async (req,res) => {
      const value = req.query.selectionVersion;
      const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
      res.json(await withWorkingRole(req,choiceVersion(number),scope=>listCatalog(catalogDb,scope)));
    }));
    router.post('/me/catalog', wrap(async (req,res) => {
      const input=body(req);
      res.json(await withWorkingRole(req,choiceVersion(input.selectionVersion),scope=>catalogCommand(catalogDb,scope,input,inventoryReady,inventoryWriteFence,stateReady),b03Ready&&input.action==='room.maintenance'?directors:['admin']));
    }));
    if (inventoryReady) {
      const selectedVersion=(req:Request)=>{
        const value=req.query.selectionVersion;
        return choiceVersion(typeof value==='string'&&/^\d+$/.test(value)?Number(value):NaN);
      };
      if(b07Ready){
        registerB07Realtime(router,catalogDb,wrap,body,withLiveRead,cookie);
        registerApprovalRoutes(router,catalogDb,wrap,body,selectedVersion,withWorkingRole,cookie);
      }
      if(b06Ready)registerB06(router,catalogDb,wrap,body,selectedVersion,withWorkingRole);
      if(maintenanceReady)registerMaintenance(router,catalogDb,wrap,body,selectedVersion,withWorkingRole);
      if(recoveryReady)registerRecoveryRoutes(router,catalogDb,wrap,body,selectedVersion,withWorkingRole);
      if(aiReady)registerAIRoutes(router,catalogDb,wrap,body,selectedVersion,withWorkingRole,cookie);
      if(integrationReady)registerIntegrationRoutes(router,catalogDb,wrap,body,selectedVersion,withWorkingRole,readyScope);
      if(supportReady)registerSupportRoutes(router,db,catalogDb,wrap,body,selectedVersion,withWorkingRole,cookie);
      if(subscriptionReady)registerServiceRoutes(router,db,catalogDb,wrap,body,selectedVersion,withWorkingRole,cookie,supportReady,integrationReady,aiReady,recoveryReady);
      if(invoiceReady)registerInvoiceRoutes(router,catalogDb,wrap,body,selectedVersion,withWorkingRole);
      if(b08Ready)registerB08(router,catalogDb,wrap,body,selectedVersion,withWorkingRole,cookie);
      if(b05Ready)registerShiftRoutes(router,catalogDb,wrap,body,selectedVersion,withWorkingRole,throttle);
      if(b04Ready){
        const base='/properties/:p/reservations/:r/misc-charges';
        router.get(base,wrap(async(req,res)=>{
          res.json(await withWorkingRole(req,selectedVersion(req),s=>listMisc(catalogDb,s,uid(req.params.r)),bookingRoles,uid(req.params.p)));
        }));
        for(const kind of ['charge','void','reduce'] as const){
          router.post(kind==='charge'?base:base+'/:originalId/'+kind,wrap(async(req,res)=>{
            const input=body(req);
            res.json(await withWorkingRole(req,choiceVersion(input.selectionVersion),s=>writeMisc(catalogDb,s,uid(req.get('Idempotency-Key')),uid(req.params.r),kind,kind==='charge'?null:uid(req.params.originalId),input),miscRoles[`misc.${kind}`],uid(req.params.p)));
          }));
        }
      }
      if(b03Ready)registerRoomCare(router,catalogDb,wrap,body,selectedVersion,withWorkingRole);
      if(b02Ready){
        const order='/properties/:p/reservations/:r';
        router.post(order+'/change-preview',wrap(async(req,res)=>{const input=body(req);res.json(await withWorkingRole(req,choiceVersion(input.selectionVersion),s=>changePreview(catalogDb,s,uid(req.params.r),input),bookingRoles,uid(req.params.p)));}));
        for(const action of ['move','reschedule','extend'] as const)router.post(order+'/'+action,wrap(async(req,res)=>{const input=body(req);res.json(await withWorkingRole(req,choiceVersion(input.selectionVersion),s=>changeStay(catalogDb,s,uid(req.get('Idempotency-Key')),uid(req.params.r),action,input),bookingRoles,uid(req.params.p)));}));
        for(const action of ['cancel','no_show'] as const)router.post(order+'/'+(action==='no_show'?'no-show':action),wrap(async(req,res)=>{const input=body(req);res.json(await withWorkingRole(req,choiceVersion(input.selectionVersion),s=>cancelStay(catalogDb,s,uid(req.get('Idempotency-Key')),uid(req.params.r),action,input),bookingRoles,uid(req.params.p)));}));
      }
      if (b01Ready) {
        const p = '/properties/:p', order = p+'/reservations/:r';
        router.get(p+'/hourly-rules',wrap(async(req,res)=>{
          res.json(await withWorkingRole(req,selectedVersion(req),s=>listHourlyRules(catalogDb,s),bookingRoles,uid(req.params.p)));
        }));
        router.get(p+'/price-limits',wrap(async(req,res)=>{
          res.json(await withWorkingRole(req,selectedVersion(req),s=>listPriceLimits(catalogDb,s),['admin'],uid(req.params.p)));
        }));
        router.get(p+'/price-preview',wrap(async(req,res)=>{
          res.json(await withWorkingRole(req,selectedVersion(req),s=>previewB01(catalogDb,s,req.query),bookingRoles,uid(req.params.p)));
        }));
        router.get(order+'/price-adjustments',wrap(async(req,res)=>{
          res.json(await withWorkingRole(req,selectedVersion(req),s=>listPriceAdjustments(catalogDb,s,uid(req.params.r),req.query.role),bookingRoles,uid(req.params.p)));
        }));
        for (const [path,write,access] of [
          ['/hourly-rules',setHourlyRule,withWorkingRole],
          ['/price-limits',setPriceLimit,withStoreGrant], // body.role is the target; the caller must still be a store admin.
          ['/daily-rates/range',setDailyRange,withWorkingRole],
        ] as const) {
          router.post(p+path,wrap(async(req,res)=>{
            const input=body(req);
            res.json(await access(req,choiceVersion(input.selectionVersion),s=>write(catalogDb,s,uid(req.get('Idempotency-Key')),input),['admin'],uid(req.params.p)));
          }));
        }
        router.post(order+'/price-adjustments',wrap(async(req,res)=>{
          const input=body(req);
          res.json(await withWorkingRole(req,choiceVersion(input.selectionVersion),s=>adjustPrice(catalogDb,s,uid(req.get('Idempotency-Key')),uid(req.params.r),input),bookingRoles,uid(req.params.p)));
        }));
        router.post(order+'/convert-overnight',wrap(async(req,res)=>{
          const input=body(req);
          res.json(await withWorkingRole(req,choiceVersion(input.selectionVersion),s=>convertHourly(catalogDb,s,uid(req.get('Idempotency-Key')),uid(req.params.r)),bookingRoles,uid(req.params.p)));
        }));
      }
      if(workbenchReady){
        const allRoles=['admin','manager','frontdesk','housekeeping'] as const;
        router.get('/properties/:p/workbench',wrap(async(req,res)=>{
          res.json(await withWorkingRole(req,selectedVersion(req),scope=>workbench(catalogDb,scope,req.query),allRoles,uid(req.params.p)));
        }));
        router.get('/properties/:p/workbench/changes',wrap(async(req,res)=>{
          res.json(await withWorkingRole(req,selectedVersion(req),scope=>workbench(catalogDb,scope,req.query,true),allRoles,uid(req.params.p)));
        }));
        router.get('/properties/:p/history',wrap(async(req,res)=>{
          const cursor=req.query.cursor;
          if(cursor!==undefined&&typeof cursor!=='string')throw new InventoryError(422,'INVALID_INVENTORY_INPUT');
          res.json(await withWorkingRole(req,selectedVersion(req),scope=>history(catalogDb,scope,cursor===undefined?undefined:uid(cursor)),bookingRoles,uid(req.params.p)));
        }));
        router.get('/properties/:p/reservation-price-preview',wrap(async(req,res)=>{
          const roomTypeId=uid(req.query.roomTypeId);
          if(typeof req.query.begin!=='string'||typeof req.query.end!=='string')throw new InventoryError(422,'INVALID_INVENTORY_INPUT');
          const begin=validatedBusinessDate(req.query.begin),end=validatedBusinessDate(req.query.end);
          const nights=(Date.parse(end)-Date.parse(begin))/86400000;if(nights<1||nights>31)throw new PricingError('INVALID_PRICING_INPUT');
          res.json(await withWorkingRole(req,selectedVersion(req),scope=>withEmployeeScope(catalogDb,scope,async tx=>quoteStoredRates(tx,{tenantId:scope.tenantId,propertyId:scope.propertyId,roomTypeId,begin,end})),bookingRoles,uid(req.params.p)));
        }));
        router.get('/me/summary',wrap(async(req,res)=>{
          res.json(await identityTransaction(db,async tx=>{
            const {s,scope}=await requireStoreRoles(tx,cookie(req),selectedVersion(req),['admin'],b07Ready?'share':'update');
            // An explicit lesser working role cannot use the old admin summary.
            // Preserve the pre-0020 input for a single-role admin only.
            if(b06Ready && req.query.role!=='admin' && (req.query.role!==undefined||scope.roles.length!==1))
              throw new IdentityError(403,'STORE_ADMIN_REQUIRED');
            const stores=[];
            for(const allowed of (await properties(tx,s.user_id)).filter(v=>v.tenant_id===scope.tenant_id&&v.roles.includes('admin'))){
              const hold=await tx.query('SELECT 1 FROM pms_identity.property_access WHERE tenant_id=$1 AND property_id=$2 AND user_id=$3 AND version=$4 AND enabled FOR SHARE',[allowed.tenant_id,allowed.property_id,s.user_id,allowed.property_version]);
              if(hold.rowCount!==1)throw new IdentityError(403,'STORE_ADMIN_REQUIRED');
              const result=await storeSummary(catalogDb,{tenantId:allowed.tenant_id,propertyId:allowed.property_id,actorId:s.user_id,authorizationVersion:allowed.membership_version,propertyVersion:allowed.property_version,b01Ready,b02Ready,b03Ready,b04Ready,b05Ready});
              stores.push({propertyId:allowed.property_id,displayName:allowed.display_name,...result});
            }
            return {tenantId:scope.tenant_id,authorizedStoresOnly:true,stores};
          }));
        }));
      }
      router.get('/properties/:p/reservations',wrap(async(req,res)=>{
        const cursor=req.query.cursor;
        if(cursor!==undefined&&typeof cursor!=='string')throw new InventoryError(422,'INVALID_INVENTORY_INPUT');
        res.json(await withWorkingRole(req,selectedVersion(req),scope=>reservations(catalogDb,scope,undefined,cursor,stateReady,businessReady),
          bookingRoles,uid(req.params.p)));
      }));
      router.get('/properties/:p/reservations/:r',wrap(async(req,res)=>{
        const id=uid(req.params.r);
        res.json(await withWorkingRole(req,selectedVersion(req),scope=>reservations(catalogDb,scope,id,undefined,stateReady,businessReady),
          bookingRoles,uid(req.params.p)));
      }));
      router.get('/properties/:p/availability',wrap(async(req,res)=>{
        res.json(await withWorkingRole(req,selectedVersion(req),scope=>availability(catalogDb,scope,req.query,stateReady),
          bookingRoles,uid(req.params.p)));
      }));
      if (pricingReady) {
        router.post('/properties/:p/daily-rates',wrap(async(req,res)=>{
          const input=body(req);
          res.json(await withWorkingRole(req,choiceVersion(input.selectionVersion),
            scope=>setDailyRate(catalogDb,scope,uid(req.get('Idempotency-Key')),input),['admin'],uid(req.params.p)));
        }));
        router.get('/properties/:p/reservations/:r/nightly-prices',wrap(async(req,res)=>{
          const id=uid(req.params.r);
          const prices=await withWorkingRole(req,selectedVersion(req),
            scope=>nightlyPrices(catalogDb,scope,id),bookingRoles,uid(req.params.p));
          if(prices===null) { res.status(404).json({code:'RESERVATION_NOT_FOUND',request_id:res.locals.requestId});return; }
          res.json(prices);
        }));
      }
      if(linkedReady){
        router.post('/properties/:p/linked-groups',wrap(async(req,res)=>{
          const input=body(req);res.json(await withWorkingRole(req,choiceVersion(input.selectionVersion),scope=>createLinkedGroup(catalogDb,scope,uid(req.get('Idempotency-Key')),input),bookingRoles,uid(req.params.p)));
        }));
        router.get('/properties/:p/linked-groups/:g',wrap(async(req,res)=>{
          res.json(await withWorkingRole(req,selectedVersion(req),scope=>linkedGroup(catalogDb,scope,uid(req.params.g)),bookingRoles,uid(req.params.p)));
        }));
        router.post('/properties/:p/linked-groups/:g/folio',wrap(async(req,res)=>{
          const input=body(req);res.json(await withWorkingRole(req,choiceVersion(input.selectionVersion),scope=>postLinkedFolio(catalogDb,scope,uid(req.get('Idempotency-Key')),uid(req.params.g),input),bookingRoles,uid(req.params.p)));
        }));
        router.get('/properties/:p/linked-groups/:g/checkout-preview',wrap(async(req,res)=>{
          const value=req.query.reservationIds;if(value!==undefined&&typeof value!=='string')throw new InventoryError(422,'INVALID_LINKED_MEMBERS');
          res.json(await withWorkingRole(req,selectedVersion(req),scope=>linkedCheckoutPreview(catalogDb,scope,uid(req.params.g),value===undefined?undefined:(value as string).split(',')),bookingRoles,uid(req.params.p)));
        }));
        router.post('/properties/:p/linked-groups/:g/checkout',wrap(async(req,res)=>{
          const input=body(req);res.json(await withWorkingRole(req,choiceVersion(input.selectionVersion),scope=>linkedCheckout(catalogDb,scope,uid(req.get('Idempotency-Key')),uid(req.params.g),input),bookingRoles,uid(req.params.p)));
        }));
      }
      if(settlementReady){
        router.post('/properties/:p/cleaning-confirm-permissions/:u',wrap(async(req,res)=>{
          const input=body(req),userId=uid(req.params.u),property=uid(req.params.p);
          if(typeof input.enabled!=='boolean')throw new InventoryError(422,'INVALID_CLEAN_CONFIRM_PERMISSION');
          const enabled=input.enabled;
          res.json(await identityTransaction(db,async tx=>{
            const {s,scope}=await requireStoreRoles(tx,cookie(req),choiceVersion(input.selectionVersion),['admin']);
            if(scope.property_id!==property)throw new InventoryError(409,'STORE_SELECTION_CHANGED');
            const {rows:[target]}=await tx.query(`SELECT a.version,a.enabled,EXISTS(
              SELECT FROM pms_app.property_roles r WHERE (r.tenant_id,r.property_id,r.user_id)=(a.tenant_id,a.property_id,a.user_id)
              AND r.role IN ('frontdesk','housekeeping'${b03Ready?",'manager'":''})) eligible FROM pms_identity.property_access a
              WHERE (a.tenant_id,a.property_id,a.user_id)=($1,$2,$3) FOR SHARE`,[scope.tenant_id,scope.property_id,userId]);
            if(!target||(enabled&&(!target.enabled||!target.eligible)))throw new InventoryError(404,'CLEAN_CONFIRM_EMPLOYEE_NOT_FOUND');
            return setCleaningGrant(catalogDb,{tenantId:scope.tenant_id,propertyId:scope.property_id,actorId:s.user_id,
              authorizationVersion:scope.membership_version,propertyVersion:scope.property_version,...readyScope},uid(req.get('Idempotency-Key')),userId,enabled,target.version);
          }));
        }));
        router.post('/properties/:p/cleaning-orders/:id/confirm',wrap(async(req,res)=>{
          const input=body(req);
          res.json(await withWorkingRole(req,choiceVersion(input.selectionVersion),scope=>confirmClean(catalogDb,scope,uid(req.get('Idempotency-Key')),uid(req.params.id)),b03Ready?b03CleaningRoles:cleaningRoles,uid(req.params.p)));
        }));
        router.get('/properties/:p/reservations/:r/account',wrap(async(req,res)=>{
          res.json(await withWorkingRole(req,selectedVersion(req),scope=>stayAccount(catalogDb,scope,uid(req.params.r)),bookingRoles,uid(req.params.p)));
        }));
        router.get('/properties/:p/day-reconciliation',wrap(async(req,res)=>{
          res.json(await withWorkingRole(req,selectedVersion(req),scope=>reconciliation(catalogDb,scope,req.query.businessDay),['admin','manager'],uid(req.params.p)));
        }));
        router.post('/properties/:p/business-day/initialize',wrap(async(req,res)=>{
          const input=body(req);res.json(await withWorkingRole(req,choiceVersion(input.selectionVersion),scope=>initializeDay(catalogDb,scope,uid(req.get('Idempotency-Key')),input),['admin'],uid(req.params.p)));
        }));
        if(businessReady)router.post('/properties/:p/reservations/:r/night-price',wrap(async(req,res)=>{const input=body(req);res.json(await withWorkingRole(req,choiceVersion(input.selectionVersion),scope=>lockNightPrice(catalogDb,scope,uid(req.get('Idempotency-Key')),uid(req.params.r),input),['manager','admin'],uid(req.params.p)));}));
        router.get('/properties/:p/night-audit/preview',wrap(async(req,res)=>{
          res.json(await withWorkingRole(req,selectedVersion(req),scope=>auditPreview(catalogDb,scope),['admin','manager'],uid(req.params.p)));
        }));
        router.post('/properties/:p/night-audit/run',wrap(async(req,res)=>{
          const input=body(req);res.json(await withWorkingRole(req,choiceVersion(input.selectionVersion),scope=>auditRun(catalogDb,scope,uid(req.get('Idempotency-Key')),input),['admin','manager'],uid(req.params.p)));
        }));
        router.get('/properties/:p/reservations/:r/checkout-preview',wrap(async(req,res)=>{
          res.json(await withWorkingRole(req,selectedVersion(req),scope=>checkoutPreview(catalogDb,scope,uid(req.params.r)),bookingRoles,uid(req.params.p)));
        }));
        router.post('/properties/:p/reservations/:r/check-out',wrap(async(req,res)=>{
          const input=body(req);res.json(await withWorkingRole(req,choiceVersion(input.selectionVersion),scope=>checkout(catalogDb,scope,uid(req.get('Idempotency-Key')),uid(req.params.r),input),bookingRoles,uid(req.params.p)));
        }));
      }
      if(folioReady) {
        router.get('/properties/:p/operations/:op',wrap(async(req,res)=>{
          const command=req.query.command;if(typeof command!=='string')throw new InventoryError(422,'INVALID_COMMAND');
          const b01Config=command==='b01.hourly_rule'||command==='b01.price_limit'||command==='b01.daily_range';
          const b01Operation=b01Ready&&(b01Config||command==='b01.price_adjust'||command==='hourly.convert');
          const b03Roles=b03Ready && Object.hasOwn(roomCareRoles,command)?roomCareRoles[command as keyof typeof roomCareRoles]:null;
          const b04Roles=b04Ready && Object.hasOwn(miscRoles,command)?miscRoles[command as keyof typeof miscRoles]:null;
          const b05Roles=b05Ready&&['shift.open','shift.seal','shift.handover'].includes(command)?bookingRoles:null;
          const b06Roles=b06Ready&&channelCommands.some(c=>c===command)?['admin','manager'] as const:null;
          const b07Roles=b07Ready&&Object.hasOwn(approvalRoles,command)?approvalRoles[command as keyof typeof approvalRoles]:null;
          const invoiceRoles=invoiceReady&&(['invoice.record','invoice.correct','invoice.permission'].includes(command))?(command==='invoice.permission'?['admin'] as const:bookingRoles):null;
          const b08CommandRoles=b08Ready&&command==='feedback.create'?b08Roles:b08Ready&&command==='feedback.update'?['admin'] as const:b08Ready&&(command==='export.operating'||command==='export.channel')?['admin','manager'] as const:null;
          if(!b07Roles&&!b06Roles&&!b05Roles&&!b04Roles&&!b03Roles&&!invoiceRoles&&!b08CommandRoles&&!(b02Ready&&['b02.move','b02.reschedule','b02.extend','b02.cancel','b02.no_show'].includes(command))&&!b01Operation&&!(workbenchReady&&(command==='inventory.book'||command==='inventory.assign'))&&command!=='folio.check_in'&&command!=='folio.post'&&!(linkedReady&&(command==='linked.create'||command==='linked.post'||command==='linked.checkout'))&&!(settlementReady&&(command==='stay.checkout'||command==='day.audit'||command==='day.initialize'||command==='night.price_lock'||command==='cleaning.confirm'||command==='cleaning.permission')))throw new InventoryError(422,'INVALID_COMMAND');
          const roles=b07Roles??b06Roles??b05Roles??b04Roles??b03Roles??invoiceRoles??b08CommandRoles??(b01Ready&&b01Config?['admin'] as const:command==='day.audit'||command==='night.price_lock'?['admin','manager'] as const:command==='day.initialize'||command==='cleaning.permission'?['admin'] as const:command==='cleaning.confirm'?(b03Ready?b03CleaningRoles:cleaningRoles):bookingRoles);
          const result=await withWorkingRole(req,selectedVersion(req),scope=>b07Roles?findApprovalReceipt(catalogDb,scope,uid(req.params.op),command as keyof typeof approvalRoles):findPropertyCommandResult(catalogDb,scope,{name:command,roles,...(b06Roles?{authorize:(tx:PoolClient,r:readonly Role[])=>reportAccess(tx,scope,r)}:{}),...(invoiceRoles?{authorize:invoiceAuthorization(scope,command,true)}:{}),...(b08CommandRoles?{authorize:async(tx:PoolClient,allowed:readonly Role[])=>{if(!scope.activeRole||!allowed.includes(scope.activeRole))throw new InventoryError(403,'STORE_ROLE_REQUIRED');await tx.query("SELECT set_config('pms.active_role',$1,true)",[scope.activeRole]);}}:{}),...(command==='cleaning.confirm'?{authorize:cleaningAuthorization(scope)}:{})},uid(req.params.op)),roles,uid(req.params.p));
          res.json(result===null?{status:'unknown'}:{status:'completed',result});
        }));
        router.post('/properties/:p/reservations/:r/check-in',wrap(async(req,res)=>{
          const input=body(req);res.json(await withWorkingRole(req,choiceVersion(input.selectionVersion),
            scope=>checkIn(catalogDb,scope,uid(req.get('Idempotency-Key')),uid(req.params.r),input,settlementReady),bookingRoles,uid(req.params.p)));
        }));
        router.post('/properties/:p/reservations/:r/folio',wrap(async(req,res)=>{
          const input=body(req);res.json(await withWorkingRole(req,choiceVersion(input.selectionVersion),
            scope=>postFolio(catalogDb,scope,uid(req.get('Idempotency-Key')),uid(req.params.r),input,settlementReady),bookingRoles,uid(req.params.p)));
        }));
        router.get('/properties/:p/reservations/:r/folio',wrap(async(req,res)=>{
          res.json(await withWorkingRole(req,selectedVersion(req),scope=>folio(catalogDb,scope,uid(req.params.r)),bookingRoles,uid(req.params.p)));
        }));
      }
      router.post('/properties/:p/reservations',wrap(async(req,res)=>{
        const input=body(req);
        res.status(201).json(await withWorkingRole(req,choiceVersion(input.selectionVersion),
          scope=>book(catalogDb,scope,uid(req.get('Idempotency-Key')),input,stateReady,pricingReady),bookingRoles,uid(req.params.p)));
      }));
      router.post('/properties/:p/reservations/:r/assign',wrap(async(req,res)=>{
        const input=body(req),order=uid(req.params.r);
        res.json(await withWorkingRole(req,choiceVersion(input.selectionVersion),
          scope=>assign(catalogDb,scope,uid(req.get('Idempotency-Key')),order,input,stateReady),bookingRoles,uid(req.params.p)));
      }));
      router.post('/properties/:p/maintenance',wrap(async(req,res)=>{
        const input=body(req);
        res.status(201).json(await withWorkingRole(req,choiceVersion(input.selectionVersion),
          scope=>addMaintenance(catalogDb,scope,uid(req.get('Idempotency-Key')),input,stateReady),b03Ready?directors:['admin'],uid(req.params.p)));
      }));
    }
  }

  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if(error instanceof PricingError) {
      const code=error.code;
      const status=code==='RATE_NOT_CONFIGURED'||code==='RATE_VERSION_CONFLICT'?409:code==='INVALID_PRICING_INPUT'||code==='PRICE_TOTAL_OUT_OF_RANGE'?422:503;
      res.status(status).json({code:status===503?'PRICING_UNAVAILABLE':code,request_id:res.locals.requestId});return;
    }
    if (error instanceof CommandError) {
      res.status(error.code==='OPERATION_CONFLICT'?409:error.code==='FORBIDDEN'?403:422)
        .json({code:error.code,request_id:res.locals.requestId}); return;
    }
    if (error instanceof PropertyScopeError && error.code==='SCOPE_DENIED') {
      res.status(403).json({code:'SCOPE_DENIED',request_id:res.locals.requestId}); return;
    }
    if (error instanceof B01Error || error instanceof IdentityError || error instanceof CatalogError || error instanceof InventoryError) { res.status(error.status).json({ code: error.code, request_id: res.locals.requestId }); return; }
    const kind = error && typeof error === 'object' ? error as { type?: string; code?: string } : {};
    if (kind.code === '42501' && workbenchReady) { res.status(403).json({code:'SCOPE_DENIED',request_id:res.locals.requestId}); return; }
    if(kind.code==='P7528'){res.status(409).json({code:'PLATFORM_ACCOUNT_SEPARATE',request_id:res.locals.requestId});return;}
    if(kind.code==='P7526'||kind.code==='P7527'){res.status(409).json({code:kind.code==='P7526'?'SUBSCRIPTION_SALES_RESTRICTED':'SUBSCRIPTION_QUOTA_REACHED',request_id:res.locals.requestId});return;}
    if (kind.code === 'P7514') { res.status(409).json({code:'SHIFT_AMOUNT_OUT_OF_RANGE',request_id:res.locals.requestId}); return; }
    if (kind.code === 'P7513') { res.status(409).json({code:'NIGHT_PRICE_VERSION_CONFLICT',request_id:res.locals.requestId}); return; }
    if (kind.code === 'P7512') { res.status(409).json({code:'POSTED_NIGHT_IMMUTABLE',request_id:res.locals.requestId}); return; }
    if (kind.code === 'P7511') { res.status(409).json({code:'HOURLY_RATE_NOT_CONFIGURED',request_id:res.locals.requestId}); return; }
    if (kind.code === 'P7510') { res.status(409).json({code:'BUSINESS_DAY_UNSET',request_id:res.locals.requestId}); return; }
    if(kind.code==='P7530'||kind.code==='P7531'||kind.code==='P7532'||kind.code==='P7533'){res.status(409).json({code:kind.code==='P7530'?'STORE_MAINTENANCE_ACTIVE':kind.code==='P7531'?'MAINTENANCE_VERSION_CONFLICT':kind.code==='P7532'?'MAINTENANCE_BUSY':'OPERATION_CONFLICT',request_id:res.locals.requestId});return;}
    if (kind.code === 'P7507') { res.status(503).json({code:'DATABASE_WRITE_VERSION_MISMATCH',request_id:res.locals.requestId}); return; }
    if(kind.code==='57014'&&_req.method==='POST'&&/^\/properties\/[^/]+\/store-maintenance\/?$/.test(_req.path)){res.status(409).json({code:'MAINTENANCE_BUSY',request_id:res.locals.requestId});return;}
    if (kind.code === '57014') { res.status(503).json({code:'REQUEST_TIMEOUT',request_id:res.locals.requestId}); return; }
    if (kind.type === 'entity.parse.failed') { res.status(400).json({ code: 'INVALID_JSON', request_id: res.locals.requestId }); return; }
    if (kind.type === 'entity.too.large') { res.status(413).json({ code: 'BODY_TOO_LARGE', request_id: res.locals.requestId }); return; }
    if (catalogDb && (_req.path==='/me/catalog' || (inventoryReady && _req.path.startsWith('/properties/'))) && (kind.code==='23505' || kind.code==='23503'
      || kind.code==='40P01' || kind.code==='40001')) {
      res.status(409).json({code:'CATALOG_CONFLICT',request_id:res.locals.requestId}); return;
    }
    if (kind.code === '23505' || kind.code === '40P01' || kind.code === '40001') {
      res.status(409).json({ code: 'IDENTITY_CONFLICT', request_id: res.locals.requestId }); return;
    }
    res.status(503).json({ code: 'IDENTITY_NOT_READY', request_id: res.locals.requestId });
  });
  return router;
}
