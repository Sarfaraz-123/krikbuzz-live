import { Activity, ChevronRight, Radio } from 'lucide-react'
import { Link, NavLink } from 'react-router-dom'

export function AppHeader() {
  return (
    <header className="app-header">
      <div className="header-inner">
        <Link className="brand" to="/matches" aria-label="Krikbuzz Live home">
          <span className="brand-mark"><Radio size={20} strokeWidth={2.5} aria-hidden="true" /></span>
          <span className="brand-name">krikbuzz<span>live</span></span>
        </Link>
        <nav aria-label="Main navigation">
          <NavLink className={({ isActive }) => `header-nav-link${isActive ? ' active' : ''}`} to="/matches" end>
            <Activity size={16} aria-hidden="true" /> Matches
          </NavLink>
        </nav>
        <div className="header-context"><span>INDIA AI OPEN 2026</span><ChevronRight size={14} aria-hidden="true" /> ROUND 2</div>
      </div>
    </header>
  )
}

