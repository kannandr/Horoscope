import { LanguageProvider } from "@/app/components/LanguageProvider";
import PanchangApp from "@/app/components/PanchangApp";

export default function Home() {
  // Use the same list on the server and client, independent of the visitor's zone.
  const zones = [...new Set(["UTC", "Asia/Kolkata", ...Intl.supportedValuesOf("timeZone")])].sort();
  return (
    <LanguageProvider>
      <PanchangApp zones={zones} />
    </LanguageProvider>
  );
}
