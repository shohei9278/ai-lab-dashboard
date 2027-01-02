// 骨入れ（v3.0 の人型）に当てられる、Tripo の用意された動き（1/2 に Tripo の文書で確かめた。v1.0 の preset:biped:* は、今の骨入れには当たらない）
// ほかを読み込まない小さなファイルに置く（作る側への決まりの文が、読み込みの輪の途中で、この一覧をまだ読めないことがないように）
export const TRIPO_MOTIONS = ["idle", "walk", "run", "dive", "climb", "jump", "slash", "shoot", "hurt", "fall", "turn"] as const;
export type TripoMotion = (typeof TRIPO_MOTIONS)[number];
