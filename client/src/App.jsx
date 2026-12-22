import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom'
import { AppHeader } from './components/AppHeader.jsx'
import { ballHistoryFixture, matchDetailFixtures, matchListFixture, scorecardFixtures } from './data/fixtures.js'
import { MatchDetailPage } from './pages/MatchDetailPage.jsx'
import { MatchesPage } from './pages/MatchesPage.jsx'
import { NotFoundPage } from './pages/NotFoundPage.jsx'
import './App.css'

const ballHistory = new Map([
  ['demo', ballHistoryFixture.balls],
])

export function AppRoutes() {
  return (
    <>
      <a className="skip-link" href="#main-content">Skip to content</a>
      <AppHeader />
      <Routes>
        <Route path="/" element={<Navigate to="/matches" replace />} />
        <Route path="/matches" element={<MatchesPage matches={matchListFixture.matches} />} />
        <Route path="/matches/:id" element={<MatchDetailPage matches={matchDetailFixtures} scorecards={scorecardFixtures} ballHistory={ballHistory} />} />
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </>
  )
}

export default function App() {
  return (
    <BrowserRouter>
      <AppRoutes />
    </BrowserRouter>
  )
}
