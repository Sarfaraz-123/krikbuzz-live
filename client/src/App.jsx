import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom'
import { AppHeader } from './components/AppHeader.jsx'
import { MatchDetailPage } from './pages/MatchDetailPage.jsx'
import { MatchesPage } from './pages/MatchesPage.jsx'
import { NotFoundPage } from './pages/NotFoundPage.jsx'
import './App.css'

export function AppRoutes() {
  return (
    <>
      <a className="skip-link" href="#main-content">Skip to content</a>
      <AppHeader />
      <Routes>
        <Route path="/" element={<Navigate to="/matches" replace />} />
        <Route path="/matches" element={<MatchesPage />} />
        <Route path="/matches/:id" element={<MatchDetailPage />} />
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
