import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { READY_PATH } from '../../../packages/contracts/src/platform-health.js';

import { SupportDesk } from './s02-platform.js';
import { PlatformDesk } from './s01-platform.js';
import { IdentityPanel } from './identity-panel.js';
import './identity.css';
import './c09.css';

function App() {
  const [status, setStatus] = useState('正在检查服务状态');
  useEffect(() => {
    const controller = new AbortController();
    void fetch(READY_PATH, { signal: controller.signal })
      .then(async response => {
        if (!response.ok) return '暂未连接到可用服务';
        const data: unknown = await response.json();
        return data && typeof data === 'object' && 'status' in data && data.status === 'ready'
          ? '服务已就绪' : '暂未连接到可用服务';
      })
      .catch(() => '暂未连接到可用服务')
      .then(message => { if (!controller.signal.aborted) setStatus(message); });
    return () => controller.abort();
  }, []);
  return (
    <div className="pms-app">
      <div className="pms-entry">
      <h1>栖云智宿 PMS</h1>
      <p>云版工程底座，暂未开放营业功能。</p>
      <p role="status">{status}</p>
      </div>
      <IdentityPanel />
    </div>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing root element');
function Entry(){
  const platform=()=>location.hash==='#/support'?'support':location.hash==='#/platform'?'platform':'hotel';
  const [ops,setOps]=useState(platform);
  useEffect(()=>{const change=()=>setOps(platform());addEventListener('hashchange',change);return()=>removeEventListener('hashchange',change);},[]);
  return ops==='support'?<SupportDesk/>:ops==='platform'?<PlatformDesk/>:<App/>;
}
createRoot(root).render(<Entry />);
