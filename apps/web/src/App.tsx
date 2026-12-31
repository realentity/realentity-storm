import { Link, Route, Routes } from "react-router-dom";
import { ToastContainer } from "react-toastify";
import { Loading } from "./components/ui";
import { useSession } from "./context/use-session";
import { AppLayout } from "./layout/AppLayout";
import { BuilderPage } from "./pages/BuilderPage";
import { CostsPage } from "./pages/CostsPage";
import { DataPage } from "./pages/DataPage";
import { DataTypePage } from "./pages/DataTypePage";
import { CredentialsPage } from "./pages/CredentialsPage";
import { HealthPage } from "./pages/HealthPage";
import { HistoryPage } from "./pages/HistoryPage";
import { InboxPage } from "./pages/InboxPage";
import { AppHome, LauncherPage } from "./pages/LauncherPage";
import { LoginPage } from "./pages/LoginPage";
import { PipelineEditorPage } from "./pages/PipelineEditorPage";
import { PipelinePage } from "./pages/PipelinePage";
import { PipelinesPage } from "./pages/PipelinesPage";
import { ProfilePage } from "./pages/ProfilePage";
import { TopicPage } from "./pages/TopicPage";
import { ProposalPage } from "./pages/ProposalPage";
import { RecipePage, RecipesPage } from "./pages/RecipesPage";
import { DailyDigestPage } from "./pages/DailyDigestPage";
import { AppEditorPage } from "./pages/AppEditorPage";
import { AppEntityPage } from "./pages/AppEntityPage";
import { AppListPage } from "./pages/AppListPage";
import { AppPage } from "./pages/AppPage";
import { AppReportPage } from "./pages/AppReportPage";
import { AppRestoreListPage, AppRestorePage } from "./pages/AppRestorePage";
import { AppsPage } from "./pages/AppsPage";
import { RunPage } from "./pages/RunPage";
import { RulesPage } from "./pages/RulesPage";
import { AccessTokenNewPage } from "./pages/AccessTokenNewPage";
import { SettingsPage } from "./pages/SettingsPage";
import { TopicsPage } from "./pages/TopicsPage";

/** Signed out: the login page for every path (the path is kept, so it opens after signing in). */
export function App() {
  const { session } = useSession();
  return (
    <>
      <ToastContainer position="bottom-right" newestOnTop />
      {session === undefined ? (
        <div className="page page-center">
          <Loading />
        </div>
      ) : session === null ? (
        <LoginPage />
      ) : (
        <Routes>
          <Route element={<AppLayout />}>
            <Route index element={<LauncherPage />} />
            <Route path="inbox" element={<InboxPage />} />
            <Route path="proposals/:proposalId" element={<ProposalPage />} />
            <Route path="pipelines" element={<PipelinesPage />} />
            <Route path="pipelines/new" element={<PipelineEditorPage />} />
            <Route path="builder" element={<BuilderPage />} />
            <Route path="builder/:chatId" element={<BuilderPage />} />
            <Route path="pipelines/:pipelineId" element={<PipelinePage />} />
            <Route path="pipelines/:pipelineId/edit" element={<PipelineEditorPage />} />
            <Route path="runs/:runId" element={<RunPage />} />
            <Route path="history" element={<HistoryPage />} />
            <Route path="rules" element={<RulesPage />} />
            <Route path="topics" element={<TopicsPage />} />
            <Route path="topics/:topicId" element={<TopicPage />} />
            <Route path="recipes" element={<RecipesPage />} />
            <Route path="recipes/:acronym" element={<RecipePage />} />
            <Route path="daily-digest" element={<DailyDigestPage />} />
            <Route path="profile" element={<ProfilePage />} />
            <Route path="credentials" element={<CredentialsPage />} />
            <Route path="costs" element={<CostsPage />} />
            <Route path="health" element={<HealthPage />} />
            <Route path="settings" element={<SettingsPage />} />
            <Route path="settings/access/new" element={<AccessTokenNewPage />} />
            <Route path="settings/:section" element={<SettingsPage />} />
            <Route path="data" element={<DataPage />} />
            <Route path="data/:appId/:type" element={<DataTypePage />} />
            <Route path="apps" element={<AppsPage />} />
            <Route path="apps/new" element={<AppEditorPage />} />
            <Route path="apps/:appId" element={<AppPage />} />
            <Route path="apps/:appId/edit" element={<AppEditorPage />} />
            <Route path="apps/:appId/restore" element={<AppRestoreListPage />} />
            <Route path="apps/:appId/restore/:point" element={<AppRestorePage />} />
            <Route path="a/:appId" element={<AppHome />} />
            <Route path="a/:appId/:type" element={<AppListPage />} />
            <Route path="a/:appId/:type/:key" element={<AppEntityPage />} />
            <Route path="r/:appId/:type" element={<AppReportPage />} />
            <Route
              path="*"
              element={
                <div className="empty">
                  <p className="empty-title">Not found</p>
                  <Link to="/">Back home</Link>
                </div>
              }
            />
          </Route>
        </Routes>
      )}
    </>
  );
}
