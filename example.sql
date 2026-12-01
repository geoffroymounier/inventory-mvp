INSERT INTO container(id,kind,label) VALUES
 ('BENCH','bench','Bench'),('I2','instrument','Instrument 2'),('T1','tube','Tube 1'),('T2','tube','Tube 2');
INSERT INTO material(id,name,category,stock_unit) VALUES ('X','Example material','reference','µL');
INSERT INTO lot(id,material_id) VALUES ('L42','X');
INSERT INTO experiment VALUES ('X8','Measurement','running');
INSERT INTO step_run(id,experiment_id,step_name,started_at) VALUES ('S3','X8','Measurement',CURRENT_TIMESTAMP);
INSERT INTO step_run_container VALUES ('S3','T1'),('S3','T2');
INSERT INTO inventory_event(id,kind,actor_id,occurred_at,event_order,moved_container_id,to_parent_id)
 VALUES ('P1','place','demo',CURRENT_TIMESTAMP,1,'T1','BENCH'),('P2','place','demo',CURRENT_TIMESTAMP,2,'T2','BENCH');
INSERT INTO inventory_event(id,kind,actor_id,occurred_at,event_order)
 VALUES ('E1','opening_balance','demo',CURRENT_TIMESTAMP,3);
INSERT INTO stock_entry VALUES ('E1',1,'L42','T1',100);
INSERT INTO inventory_event(id,kind,actor_id,occurred_at,event_order) VALUES ('Q1','qc','demo',CURRENT_TIMESTAMP,4);
INSERT INTO qc_decision VALUES ('Q1','L42','passed','Example incoming check');
