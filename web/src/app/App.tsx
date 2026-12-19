import { ChakraProvider } from '@chakra-ui/react';
import { ThemeProvider } from 'next-themes';
import { BrowserRouter } from 'react-router-dom';
import { I18nProvider } from '../i18n/I18nProvider';
import { AppearanceProvider } from '../theme/AppearanceProvider';
import { system } from '../theme/system';
import { AppRoutes } from './router';

export function App() {
  return (
    <ChakraProvider value={system}>
      <ThemeProvider
        attribute="class"
        defaultTheme="system"
        enableSystem
        enableColorScheme
        disableTransitionOnChange
        storageKey="starhelm.theme"
      >
        <AppearanceProvider>
          <I18nProvider>
            <BrowserRouter>
              <AppRoutes />
            </BrowserRouter>
          </I18nProvider>
        </AppearanceProvider>
      </ThemeProvider>
    </ChakraProvider>
  );
}
