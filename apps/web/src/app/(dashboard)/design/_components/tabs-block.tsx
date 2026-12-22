import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@onecli/ui/components/tabs";
import {
  AnimatedTabList,
  AnimatedTabs,
  AnimatedTabTrigger,
} from "@onecli/ui/components/animated-tabs";
import { FORCED } from "./forced-states";
import { GalleryBlock } from "./gallery-block";
import { StateCell } from "./state-cell";

const SECTIONS = ["Services", "Agent sessions", "People", "Activity"] as const;

export const TabsBlock = () => (
  <GalleryBlock
    name="Tabs"
    summary="Page tabs: one bordered box, a hairline between tabs, the open one filled. 32px, 13px words."
  >
    <StateCell state="default, first selected" wide>
      <Tabs defaultValue="Services">
        <TabsList>
          {SECTIONS.map((section) => (
            <TabsTrigger key={section} value={section}>
              {section}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="Services" className="text-muted-foreground text-sm">
          Arrow keys move between tabs.
        </TabsContent>
      </Tabs>
    </StateCell>
    <StateCell state="hover on Agent sessions, focus on People" wide>
      <Tabs defaultValue="Services">
        <TabsList>
          <TabsTrigger value="Services">Services</TabsTrigger>
          <TabsTrigger value="Agent sessions" className={FORCED.hoverSegment}>
            Agent sessions
          </TabsTrigger>
          <TabsTrigger value="People" className={FORCED.focusInset}>
            People
          </TabsTrigger>
          <TabsTrigger value="Activity" disabled>
            Activity
          </TabsTrigger>
        </TabsList>
      </Tabs>
    </StateCell>
    <StateCell state="in a dialog, full width" wide>
      <Tabs defaultValue="key">
        <TabsList className="w-full">
          <TabsTrigger value="app">Connected app</TabsTrigger>
          <TabsTrigger value="key">API key</TabsTrigger>
          <TabsTrigger value="llm">LLM key</TabsTrigger>
        </TabsList>
      </Tabs>
    </StateCell>
    <StateCell state="animated tabs (section titles)" wide>
      <AnimatedTabs defaultValue="apps" className="w-full">
        <AnimatedTabList>
          <AnimatedTabTrigger value="apps">Apps</AnimatedTabTrigger>
          <AnimatedTabTrigger value="custom">Custom</AnimatedTabTrigger>
        </AnimatedTabList>
      </AnimatedTabs>
    </StateCell>
  </GalleryBlock>
);
