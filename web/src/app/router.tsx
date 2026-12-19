import { Navigate, Route, Routes } from 'react-router-dom';
import { AppShell } from './AppShell';
import { WorkbenchPage } from '../pages/WorkbenchPage';
import { NotFoundPage, SessionDetailPage, TodosPage, UsagePage } from '../pages/PlaceholderPage';

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route path="/" element={<WorkbenchPage />} />
        <Route path="/todos" element={<TodosPage />} />
        <Route path="/usage" element={<UsagePage />} />
        <Route path="/sessions/:sessionId" element={<SessionDetailPage />} />
        <Route path="/permissions" element={<Navigate to="/todos" replace />} />
        <Route path="/reminders" element={<Navigate to="/todos" replace />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
