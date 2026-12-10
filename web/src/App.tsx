import { useMemo } from 'react';
import { RouterProvider } from 'react-router-dom';
import { ApiProvider } from '@/api/provider';
import { ThemeProvider } from '@/components/shell/theme';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Toaster } from '@/components/ui/sonner';
import { createRouter } from '@/routes';

export default function App() {
  const router = useMemo(() => createRouter(), []);
  return (
    <ThemeProvider>
      <ApiProvider>
        <TooltipProvider>
          <RouterProvider router={router} />
          <Toaster />
        </TooltipProvider>
      </ApiProvider>
    </ThemeProvider>
  );
}
