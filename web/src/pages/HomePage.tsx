import { useSearchParams } from 'react-router';
import { localCatalog } from '../platform/studioSpace';
import { CommunityPage } from '../router/lazyPages';
import { HomeView } from '../components/home/HomeView';

export function HomePage() {
  const [params] = useSearchParams();
  return localCatalog && params.get('templates') === 'all' ? <CommunityPage /> : <HomeView />;
}

export default HomePage;
