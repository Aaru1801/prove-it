import { Composition } from "remotion";
import { DURATION, ProveItDemo } from "./ProveItDemo";

export const RemotionRoot: React.FC = () => (
  <Composition id="ProveItDemo" component={ProveItDemo} durationInFrames={DURATION} fps={30} width={1920} height={1080} />
);
