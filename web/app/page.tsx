import { LanguageProvider } from "@/app/components/LanguageProvider";
import PanchangApp from "@/app/components/PanchangApp";

export default function Home() {
  return (
    <LanguageProvider>
      <PanchangApp />
    </LanguageProvider>
  );
}
