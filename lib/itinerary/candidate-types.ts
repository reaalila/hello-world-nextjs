type CandidateIdentity = {
  requestId: string;
  chainRunId: string | null;
  chainId: string;
  chainVersion: number;
  slot: number;
  style: { id: string; slug: string; name: string };
};

export type CandidateDraft = {
  outputId: string;
  title: string;
  guide: string;
  userRequest: string;
  modelName: string;
  photoPlace: string;
  photoPlaces: string[];
};

export type Candidate = CandidateIdentity & (
  | { status: "succeeded"; outputId: string; draft: CandidateDraft }
  | { status: "failed"; error: string }
);

export type CandidateResult = {
  requestId: string;
  mix: { id: string; slug: string; version: number };
  status: "succeeded" | "partially_succeeded" | "failed";
  candidates: Candidate[];
};
